#!/usr/bin/env node
import { banner, cliVersion, colorLevel } from './banner.js'
import { type InitFlags, copySqlJsAssets, runInit } from './init.js'
import { type RelayFlags, runRelay } from './relay.js'

const HELP = `anodb — Absolutely No DB

Usage:
  npx @anodb/cli init [options]     set up anoDB in this project (interactive)
  npx anodb assets             copy the sql.js files into <public>/anodb (browser apps)
  npx anodb relay deploy       host your own relay on Cloudflare (Workers + Durable Objects);
                               with --blobs, file storage on R2 too
  npx anodb relay dev          run that relay locally (ws://localhost:8787)

Options:
  --lang ja|en                 language of the prompts
  --env browser|tauri|electron|expo|node
  --framework react|vue|svelte|none
  --db sqlite|pglite|postgres  database (Node / Electron): SQLite, PGlite (Postgres in WASM),
                               or a PostgreSQL server (Node; e.g. Docker)
  --database-url <url>         PostgreSQL connection URL (with --db postgres)
  --app-id <id>
  --keys stored|recovery|signer   end-user key handling (non-Node)
  --identity <nsec|hex>        import an identity key (Node)
  --device-name <name>
  --relays <url,url>           relay URLs; "cloudflare" deploys your own relay (anodb relay deploy)
  --blobs / --no-blobs         with --relays cloudflare (init) or relay deploy: file storage on R2
  --check / --no-check         relay connectivity check
  --install / --no-install     install packages
  --wire / --no-wire           wrap the app in <DBProvider> (React) / add AnodbModule (NestJS)
  --prisma / --no-prisma       PostgreSQL: move the Prisma models onto anoDB
  --import / --no-import       PostgreSQL + Prisma: copy the existing rows
  --yes                        accept defaults, no prompts
  --force                      overwrite generated files

Relay options:
  --name <worker>              Worker name (default anodb-relay; remembered in .anodb/relay)
  --kinds anodb|*|<k,k>        accepted event kinds (default: the kinds anoDB uses)
  --dir <path>                 where wrangler.toml / relay.json live (default .anodb/relay)
  --dry-run                    build the Worker without deploying
  --port <n>                   port for relay dev
  (relay deploy --blobs needs R2 enabled on the account; the setting is remembered)
`

function parseRelay(argv: string[]): RelayFlags {
  const flags: RelayFlags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const val = () => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`missing value for ${a}`)
      return v
    }
    switch (a) {
      case '--lang': {
        const v = val()
        if (v !== 'ja' && v !== 'en') throw new Error('--lang must be one of ja, en')
        flags.lang = v
        break
      }
      case '--name': flags.name = val(); break
      case '--kinds': flags.kinds = val(); break
      case '--dir': flags.dir = val(); break
      case '--dry-run': flags.dryRun = true; break
      case '--port': flags.port = Number(val()); break
      case '--blobs': flags.blobs = true; break
      case '--no-blobs': flags.blobs = false; break
      default: throw new Error(`unknown option ${a}`)
    }
  }
  return flags
}

function parse(argv: string[]): { cmd: string | undefined; flags: InitFlags } {
  const flags: InitFlags = {}
  const [cmd, ...rest] = argv
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    const oneOf = <T extends string>(...allowed: T[]): T => {
      const v = val()
      if (!(allowed as string[]).includes(v)) throw new Error(`${a} must be one of ${allowed.join(', ')}`)
      return v as T
    }
    const val = () => {
      const v = rest[++i]
      if (v === undefined) throw new Error(`missing value for ${a}`)
      return v
    }
    switch (a) {
      case '--lang': flags.lang = oneOf('ja', 'en'); break
      case '--env': flags.env = oneOf('browser', 'tauri', 'electron', 'expo', 'node'); break
      case '--framework': flags.framework = oneOf('react', 'vue', 'svelte', 'none'); break
      case '--db': flags.db = oneOf('sqlite', 'pglite', 'postgres'); break
      case '--database-url': flags.databaseUrl = val(); break
      case '--app-id': flags.appId = val(); break
      case '--keys': flags.keys = oneOf('stored', 'recovery', 'signer'); break
      case '--identity': flags.identity = val(); break
      case '--device-name': flags.deviceName = val(); break
      case '--relays': flags.relays = val().split(',').map((s) => s.trim()).filter(Boolean); break
      case '--blobs': flags.blobs = true; break
      case '--no-blobs': flags.blobs = false; break
      case '--check': flags.check = true; break
      case '--no-check': flags.check = false; break
      case '--install': flags.install = true; break
      case '--no-install': flags.install = false; break
      case '--wire': flags.wire = true; break
      case '--no-wire': flags.wire = false; break
      case '--prisma': flags.prisma = true; break
      case '--no-prisma': flags.prisma = false; break
      case '--import': flags.importData = true; break
      case '--no-import': flags.importData = false; break
      case '--yes': case '-y': flags.yes = true; break
      case '--force': flags.force = true; break
      default: throw new Error(`unknown option ${a}`)
    }
  }
  return { cmd, flags }
}

try {
  const argv = process.argv.slice(2)
  if (argv[0] === 'relay') {
    await runRelay(argv[1], parseRelay(argv.slice(2)), { cwd: process.cwd() })
    process.exit(0)
  }
  const { cmd, flags } = parse(argv)
  if (cmd === 'assets') {
    const out = copySqlJsAssets(process.cwd())
    if (!out) throw new Error('sql.js is not installed (npm install sql.js)')
    console.log(`anodb: copied sql.js to ${out}/`)
    process.exit(0)
  }
  const help = cmd === undefined || cmd === '--help' || cmd === '-h'
  // The cyan → purple banner, only in a terminal (not when piped or captured).
  if ((cmd === 'init' || help) && process.stdout.isTTY) {
    process.stdout.write(banner({ level: colorLevel(process.env, true), columns: process.stdout.columns, version: cliVersion() }))
  }
  if (cmd !== 'init') {
    console.log(HELP)
    process.exit(help ? 0 : 1)
  }
  await runInit(flags, { cwd: process.cwd() })
  process.exit(0)
} catch (e) {
  console.error(`anodb: ${(e as Error).message}`)
  process.exit(1)
}
