import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { bytesToHex, generateSecretKey, getPublicKey, nsecEncode, parseSecretKey, signWith } from '../crypto.js'
import { DEFAULT_RELAYS } from '../defaults.js'
import { createDelegation } from '../identity.js'
import { bytesToBase64 } from '../keystore/env.js'
import { TAG, WRAP_KIND } from '../protocol.js'
import { RelayPool, normalizeRelayUrl } from '../relay-pool.js'
import { quoteIdent } from '../schema.js'
import { localSigner } from '../signer.js'
import type { ColumnType } from '../types.js'
import { type Lang, type Messages, detectLang, messages } from './i18n.js'
import { findAppModule, nestModuleTemplate, wireNestModule } from './nest.js'
import { type NetOptions, netLines } from './net.js'
import { type RelayState, runRelay } from './relay.js'
import { selectWithKeys } from './select.js'
import {
  type PrismaSchema,
  anodbTables,
  droppedFields,
  findPrismaSchema,
  parsePrismaSchema,
  rewritePrismaSchema,
  siblingDatabaseUrl,
  splitDatabaseUrl,
  withoutPrismaMigrate,
} from './prisma.js'

export type Env = 'browser' | 'tauri' | 'electron' | 'expo' | 'node'
export type Framework = 'react' | 'vue' | 'svelte' | 'none'
export type KeyMode = 'stored' | 'recovery' | 'signer'
export type WebStack = 'next' | 'vite' | 'sveltekit' | 'nuxt' | 'other'
/**
 * Storage engine. PGlite (Postgres in WASM) is offered where anoDB runs in Node (servers, Electron
 * main); a PostgreSQL server (node-postgres) on Node servers.
 */
export type Database = 'sqlite' | 'pglite' | 'postgres'

export interface Choice<T> {
  label: string
  value: T
}

export interface Prompter {
  select<T>(question: string, choices: Choice<T>[], defaultIndex: number): Promise<T>
  input(question: string, defaultValue: string): Promise<string>
  confirm(question: string, defaultValue: boolean): Promise<boolean>
  log(line: string): void
}

export interface InitFlags {
  lang?: Lang
  env?: Env
  framework?: Framework
  db?: Database
  /** PostgreSQL connection URL (with `db: 'postgres'`). */
  databaseUrl?: string
  appId?: string
  keys?: KeyMode
  identity?: string
  deviceName?: string
  /** Relay URLs, or `['cloudflare']` to deploy your own relay (`anodb relay deploy`). */
  relays?: string[]
  /** With a Cloudflare relay: file storage on R2 too (`relay deploy --blobs`). */
  blobs?: boolean
  check?: boolean
  install?: boolean
  /** Wrap the app in <DBProvider> automatically (React), or add AnodbModule to AppModule (NestJS). */
  wire?: boolean
  /** PostgreSQL + Prisma: move the Prisma models onto anoDB (schema, schema.prisma, DATABASE_URL). */
  prisma?: boolean
  /** PostgreSQL + Prisma: copy the existing rows into anoDB. */
  importData?: boolean
  yes?: boolean
  force?: boolean
}

export interface InitDeps {
  cwd: string
  prompter?: Prompter
  /** Install packages; default spawns the detected package manager. */
  install?: (pm: string, pkgs: string[], cwd: string) => Promise<void>
  /** Copy sql.js assets; default copies from the project's node_modules. */
  copyAssets?: (cwd: string) => string | null
  /** Relay check; default publishes and reads back a throwaway envelope. */
  checkRelay?: (url: string) => Promise<boolean>
  env?: Record<string, string | undefined>
  /** Run the project's Prisma CLI (`prisma generate`); default spawns `npx prisma`. */
  runPrisma?: (args: string[], cwd: string) => Promise<void>
  /** Deploy your own relay; default runs `anodb relay deploy` (wrangler) in the project. */
  deployRelay?: (opts: { blobs: boolean; lang: Lang; cwd: string }) => Promise<RelayState | null>
}

export interface InitResult {
  env: Env
  framework: Framework
  db: Database
  appId: string
  files: string[]
  recoveryKey: string | null
  packages: string[]
  /** File the provider (or NestJS module) was wired into, if any. */
  wired: string | null
  /** PostgreSQL: whether init created the database. */
  createdDatabase?: boolean
  /** Prisma models moved onto anoDB. */
  prismaModels?: string[]
  /** Rows copied from the previous database, per table. */
  imported?: Record<string, number>
}

const PACKAGES: Record<Env, string[]> = {
  browser: ['@anodb/core', 'sql.js'],
  tauri: ['@anodb/core', 'sql.js'],
  electron: ['@anodb/core'],
  expo: ['@anodb/core', 'expo-sqlite', 'expo-secure-store'],
  node: ['@anodb/core'],
}

const DRIVERS: Record<Env, string> = {
  browser: 'sql.js (WASM) + IndexedDB',
  tauri: 'sql.js (WASM) + IndexedDB',
  electron: 'node:sqlite (main process)',
  expo: 'expo-sqlite',
  node: 'node:sqlite',
}

const PGLITE_PACKAGE = '@electric-sql/pglite'

/** Environments where the database can be chosen (anoDB runs in Node there). */
export const supportsPglite = (env: Env): boolean => env === 'node' || env === 'electron'

/** Environments where a PostgreSQL server can be chosen (servers). */
export const supportsPostgres = (env: Env): boolean => env === 'node'

/** Folder PGlite stores its files in (Node template), relative to the project. */
export const PGLITE_DIR = 'anodb-pgdata'

/** Default PostgreSQL URL offered by the wizard (a local Docker `postgres` image). */
export const DEFAULT_DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:5432/postgres'

export function packagesFor(env: Env, db: Database, ts = false): string[] {
  if (db === 'postgres' && supportsPostgres(env)) return [...PACKAGES[env], 'pg', ...(ts ? ['@types/pg'] : [])]
  return db === 'pglite' && supportsPglite(env) ? [...PACKAGES[env], PGLITE_PACKAGE] : PACKAGES[env]
}

const POSTGRES_TOOLING = ['@prisma/client', 'prisma', 'drizzle-orm', 'typeorm', '@mikro-orm/core', 'sequelize', 'knex', 'pg', 'postgres']

/**
 * The default choice: PGlite when the project uses it, a PostgreSQL server when it already uses
 * Postgres tooling (PGlite where a server is not offered, i.e. Electron), else SQLite.
 */
export function detectDatabase(cwd: string, env: Env = 'node'): Database {
  const pkg = readPackageJson(cwd)
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  if (PGLITE_PACKAGE in deps) return 'pglite'
  if (POSTGRES_TOOLING.some((n) => n in deps)) return supportsPostgres(env) ? 'postgres' : 'pglite'
  return 'sqlite'
}

/** `DATABASE_URL` from the environment or the project's .env (what Prisma / TypeORM already use). */
function existingDatabaseUrl(cwd: string, env: Record<string, string | undefined>): { url: string; anodb: boolean } | null {
  const vars: Record<string, string> = {}
  const path = join(cwd, '.env')
  if (existsSync(path)) {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const m = /^\s*(ANODB_DATABASE_URL|DATABASE_URL)\s*=\s*["']?([^"'\s]+)["']?/.exec(line)
      if (m) vars[m[1]!] = m[2]!
    }
  }
  const anodb = env.ANODB_DATABASE_URL ?? vars.ANODB_DATABASE_URL
  if (anodb) return { url: anodb, anodb: true }
  const app = env.DATABASE_URL ?? vars.DATABASE_URL
  return app ? { url: app, anodb: false } : null
}

/** Whether relative imports need an explicit \`.js\` (JavaScript, or TypeScript with node16 / nodenext resolution). */
export function needsJsExtension(cwd: string, ts: boolean): boolean {
  if (!ts) return true
  try {
    return /"module(?:Resolution)?"\s*:\s*"node(?:16|18|20|next)"/i.test(readFileSync(join(cwd, 'tsconfig.json'), 'utf8'))
  } catch {
    return false
  }
}

const hasDep = (cwd: string, name: string) => {
  const pkg = readPackageJson(cwd)
  return name in { ...pkg.dependencies, ...pkg.devDependencies }
}

interface PackageJson {
  name?: string
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function readPackageJson(cwd: string): PackageJson {
  try {
    return JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  } catch {
    return {}
  }
}

export function detectEnv(cwd: string): { env: Env; framework: Framework } {
  const pkg = readPackageJson(cwd)
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  const has = (n: string) => n in deps
  const env: Env = has('@tauri-apps/api')
    ? 'tauri'
    : has('electron')
      ? 'electron'
      : has('expo') || has('react-native')
        ? 'expo'
        : has('vite') || has('next') || has('react-dom') || has('vue') || has('svelte') || has('@sveltejs/kit')
          ? 'browser'
          : 'node'
  const framework: Framework = has('react') ? 'react' : has('vue') ? 'vue' : has('svelte') ? 'svelte' : 'none'
  return { env, framework }
}

export function detectWebStack(cwd: string): WebStack {
  const pkg = readPackageJson(cwd)
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  if ('next' in deps) return 'next'
  if ('@sveltejs/kit' in deps) return 'sveltekit'
  if ('nuxt' in deps) return 'nuxt'
  if ('vite' in deps) return 'vite'
  return 'other'
}

/** Folder whose files are served at the site root. */
export function publicDir(cwd: string): string {
  return detectWebStack(cwd) === 'sveltekit' ? 'static' : 'public'
}

const ASSET_FILES = ['sql-wasm.js', 'sql-wasm.wasm']

/**
 * Copy the sql.js WASM build into `<public>/anodb/` so the browser driver can load it without any
 * bundler configuration. Returns the folder, or null if sql.js is not installed.
 */
export function copySqlJsAssets(cwd: string): string | null {
  let dist: string
  try {
    dist = dirname(createRequire(join(cwd, 'package.json')).resolve('sql.js/dist/sql-wasm.wasm'))
  } catch {
    return null
  }
  const out = join(publicDir(cwd), 'anodb')
  mkdirSync(join(cwd, out), { recursive: true })
  for (const f of ASSET_FILES) copyFileSync(join(dist, f), join(cwd, out, f))
  return out
}

/** Keep the assets in sync with the installed sql.js: `"postinstall": "anodb assets"`. */
function addPostinstall(cwd: string): boolean {
  const path = join(cwd, 'package.json')
  if (!existsSync(path)) return false
  const raw = readFileSync(path, 'utf8')
  const pkg = JSON.parse(raw) as PackageJson
  const cur = pkg.scripts?.postinstall
  if (cur?.includes('anodb assets')) return false
  pkg.scripts = { ...pkg.scripts, postinstall: cur ? `${cur} && anodb assets` : 'anodb assets' }
  const indent = /^(\s+)"/m.exec(raw)?.[1] ?? '  '
  writeFileSync(path, `${JSON.stringify(pkg, null, indent)}\n`)
  return true
}

function ensureIgnored(path: string, entry: string): boolean {
  const content = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (content.split('\n').some((l) => l.trim() === entry || l.trim() === `/${entry}`)) return false
  writeFileSync(path, `${content}${content && !content.endsWith('\n') ? '\n' : ''}${entry}\n`)
  return true
}

const posix = (p: string) => p.split(sep).join('/')

function importPath(fromFile: string, toFile: string): string {
  const rel = posix(relative(dirname(fromFile), toFile)).replace(/\.(tsx?|jsx?)$/, '')
  return rel.startsWith('.') ? rel : `./${rel}`
}

function findFirst(cwd: string, candidates: string[]): string | null {
  return candidates.find((c) => existsSync(join(cwd, c))) ?? null
}

/**
 * Wrap the app in <DBProvider>: Next.js `app/layout` ({children} inside <body>) or a Vite
 * `src/main` (<App />). Only edits when the pattern occurs exactly once.
 */
export function wireProvider(cwd: string, providerFile: string): string | null {
  const exts = ['tsx', 'jsx', 'js', 'ts']
  const layout = findFirst(cwd, ['src/app', 'app'].flatMap((d) => exts.map((e) => `${d}/layout.${e}`)))
  const main = findFirst(cwd, ['src/main', 'src/index'].flatMap((b) => exts.map((e) => `${b}.${e}`)))
  for (const [file, pattern, replacement] of [
    [layout, /(<body[^>]*>\s*)\{\s*children\s*\}/g, '$1<DBProvider>{children}</DBProvider>'],
    [main, /<App\s*\/>/g, '<DBProvider><App /></DBProvider>'],
  ] as const) {
    if (!file) continue
    const path = join(cwd, file)
    const src = readFileSync(path, 'utf8')
    if (src.includes('DBProvider')) return null
    if ((src.match(pattern) ?? []).length !== 1) continue
    const imp = `import { DBProvider } from '${importPath(file, providerFile)}'\n`
    const lines = src.split('\n')
    let lastImport = -1
    lines.forEach((l, i) => {
      if (/^import\s/.test(l) || (lastImport >= 0 && i === lastImport + 1 && /^\s+.*from\s+['"]/.test(l))) lastImport = i
    })
    // multi-line imports: advance to the line that closes the statement
    while (lastImport >= 0 && lastImport < lines.length - 1 && !/['"];?\s*$/.test(lines[lastImport]!)) lastImport++
    lines.splice(lastImport + 1, 0, imp.trimEnd())
    writeFileSync(path, lines.join('\n').replace(pattern, replacement))
    return file
  }
  return null
}

export function detectPackageManager(cwd: string): string {
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(cwd, 'bun.lockb')) || existsSync(join(cwd, 'bun.lock'))) return 'bun'
  return 'npm'
}

export async function runInit(flags: InitFlags, deps: InitDeps): Promise<InitResult> {
  const p = deps.prompter ?? terminalPrompter()
  const auto = flags.yes === true
  const ask = async <T>(flagValue: T | undefined, question: () => Promise<T>, fallback: T): Promise<T> =>
    flagValue !== undefined ? flagValue : auto ? fallback : question()

  // ① language
  const detectedLang = detectLang(deps.env ?? process.env)
  const lang = await ask(
    flags.lang,
    () => p.select(messages.en.language, [{ label: '日本語', value: 'ja' as Lang }, { label: 'English', value: 'en' as Lang }], detectedLang === 'ja' ? 0 : 1),
    detectedLang,
  )
  const m: Messages = messages[lang]

  // ② environment & framework
  const detected = detectEnv(deps.cwd)
  const envChoices: Choice<Env>[] = (
    [
      ['browser', m.envBrowser],
      ['tauri', m.envTauri],
      ['electron', m.envElectron],
      ['expo', m.envExpo],
      ['node', m.envNode],
    ] as const
  ).map(([value, label]) => ({ value, label: value === detected.env ? `${label}${m.detected}` : label }))
  const env = await ask(flags.env, () => p.select(m.env, envChoices, envChoices.findIndex((c) => c.value === detected.env)), detected.env)

  let framework: Framework = 'none'
  if (env !== 'node') {
    const fw: Choice<Framework>[] = [
      { label: 'React', value: 'react' },
      { label: 'Vue', value: 'vue' },
      { label: 'Svelte', value: 'svelte' },
      { label: m.none, value: 'none' },
    ]
    framework = await ask(flags.framework, () => p.select(m.framework, fw, fw.findIndex((c) => c.value === detected.framework)), detected.framework)
  }

  // ②' database (where anoDB runs in Node)
  let db: Database = 'sqlite'
  let databaseUrl: string | null = null
  let previousUrl: string | null = null
  let prisma: PrismaSchema | null = null
  let importData = false
  if (supportsPglite(env)) {
    const detectedDb = detectDatabase(deps.cwd, env)
    const options: Array<readonly [Database, string]> = [
      ['sqlite', m.dbSqlite],
      ['pglite', m.dbPglite],
      ...(supportsPostgres(env) ? [['postgres', m.dbPostgres] as const] : []),
    ]
    const dbChoices: Choice<Database>[] = options.map(([value, label]) => ({ value, label: value === detectedDb ? `${label}${m.detected}` : label }))
    db = await ask(flags.db, () => p.select(m.db, dbChoices, dbChoices.findIndex((c) => c.value === detectedDb)), detectedDb)
    if (db === 'postgres' && !supportsPostgres(env)) {
      p.log(m.dbPostgresUnsupported)
      db = 'sqlite'
    }
    if (db === 'postgres') {
      const found = existingDatabaseUrl(deps.cwd, deps.env ?? process.env)
      previousUrl = found?.anodb ? null : (found?.url ?? null)
      // A database of its own next to the app's: Prisma's migrate would otherwise treat anoDB's tables as drift.
      const known = found ? (found.anodb ? found.url : siblingDatabaseUrl(found.url)) : DEFAULT_DATABASE_URL
      databaseUrl = (await ask(flags.databaseUrl, () => p.input(m.dbUrl, known), known)).trim() || known
      if (previousUrl === databaseUrl) previousUrl = null
      // Prisma: move its models onto anoDB, and optionally their rows
      const schemaPath = findPrismaSchema(deps.cwd)
      const parsed = schemaPath ? parsePrismaSchema(readFileSync(join(deps.cwd, schemaPath), 'utf8'), schemaPath) : null
      if (parsed && parsed.models.length > 0) {
        if (await ask(flags.prisma, () => p.confirm(m.prismaAdopt(parsed.models.map((x) => x.name).join(', '), schemaPath!), true), true)) {
          prisma = parsed
          if (previousUrl && parsed.models.some((x) => !x.adopted)) {
            importData = await ask(flags.importData, () => p.confirm(m.importData(redactUrl(previousUrl!)), true), true)
          }
        }
      }
    }
  } else if (flags.db === 'pglite') {
    p.log(m.dbPgliteUnsupported)
  } else if (flags.db === 'postgres') {
    p.log(m.dbPostgresUnsupported)
  }
  p.log(`${m.driver}: ${db === 'pglite' ? 'PGlite (Postgres, WASM)' : db === 'postgres' ? 'PostgreSQL server (pg)' : DRIVERS[env]}`)

  // ③ appId
  const pkgName = readPackageJson(deps.cwd).name ?? 'my-app'
  const appId = (await ask(flags.appId, () => p.input(m.appId, pkgName), pkgName)).trim() || pkgName

  // ④ keys
  let keyMode: KeyMode = 'stored'
  let recoveryKey: string | null = null
  let envVars: Record<string, string> | null = null
  if (env !== 'node') {
    keyMode = await ask(
      flags.keys,
      () =>
        p.select(
          m.keysUser,
          [
            { label: m.keyStored, value: 'stored' as KeyMode },
            { label: m.keyRecovery, value: 'recovery' as KeyMode },
            { label: m.keySigner, value: 'signer' as KeyMode },
          ],
          0,
        ),
      'stored',
    )
  } else {
    let identity: Uint8Array
    const importKey =
      flags.identity !== undefined
        ? true
        : auto
          ? false
          : await p.select(m.keysNode, [{ label: m.idNew, value: false }, { label: m.idImport, value: true }], 0)
    if (importKey) {
      identity = parseSecretKey(flags.identity ?? (await p.input(m.idPrompt, '')))
    } else {
      identity = generateSecretKey()
      recoveryKey = nsecEncode(identity)
    }
    const deviceName = await ask(flags.deviceName, () => p.input(m.deviceName, 'server'), 'server')
    const deviceSk = generateSecretKey()
    const delegation = await createDelegation(localSigner(identity), getPublicKey(deviceSk), deviceName, Date.now())
    envVars = {
      ANODB_APP_ID: appId,
      ANODB_DEVICE_KEY: nsecEncode(deviceSk),
      ANODB_DELEGATION: bytesToBase64(new TextEncoder().encode(JSON.stringify(delegation))),
      ...(databaseUrl ? { ANODB_DATABASE_URL: databaseUrl } : {}),
      // Prisma now reads and writes anoDB's database; the old URL is kept for going back.
      ...(prisma && databaseUrl ? { DATABASE_URL: databaseUrl, ...(previousUrl ? { ANODB_PREVIOUS_DATABASE_URL: previousUrl } : {}) } : {}),
    }
    identity.fill(0)
  }

  // ⑤ relays
  let relays: string[] | null = null
  const net: NetOptions = { relays: null }
  type RelayMode = 'auto' | 'custom' | 'cloudflare'
  let relayMode: RelayMode = 'auto'
  if (flags.relays?.length === 1 && flags.relays[0] === 'cloudflare') relayMode = 'cloudflare'
  else if (flags.relays) relays = flags.relays.map(normalizeRelayUrl)
  else if (!auto) {
    relayMode = await p.select<RelayMode>(
      m.relays,
      [
        { label: m.relaysDefault, value: 'auto' },
        { label: m.relaysCloudflare, value: 'cloudflare' },
        { label: m.relaysCustom, value: 'custom' },
      ],
      0,
    )
    if (relayMode === 'custom') relays = (await p.input(m.relaysPrompt, DEFAULT_RELAYS.join(','))).split(',').map((s) => normalizeRelayUrl(s.trim())).filter(Boolean)
  }
  if (relayMode === 'cloudflare') {
    // R2 asks for a payment method, so file storage is opt-in.
    const blobs = await ask(flags.blobs, () => p.confirm(m.relaysBlobs, false), false)
    p.log(m.relaysDeploying)
    const deploy = deps.deployRelay ?? ((o) => runRelay('deploy', { lang: o.lang, blobs: o.blobs }, { cwd: o.cwd }))
    let state: RelayState | null = null
    try {
      state = await deploy({ blobs, lang, cwd: deps.cwd })
    } catch (e) {
      p.log(m.relaysDeployFailed((e as Error).message))
    }
    if (state?.url) {
      relays = [state.url]
      net.autoRelays = true
      if (state.blobUrl) net.blobServers = [state.blobUrl]
    } else if (state) p.log(m.relaysDeployFailed(m.relaysNoUrl))
  }
  net.relays = relays
  const doCheck = await ask(flags.check, () => p.confirm(m.check, true), false)
  if (doCheck) {
    p.log(m.checking)
    const check = deps.checkRelay ?? checkRelay
    for (const url of relays ?? DEFAULT_RELAYS) p.log((await check(url)) ? `  ✔ ${url}  ${m.checkOk}` : `  ✖ ${url}  ${m.checkNg}`)
  }

  // ⑥ files
  const ts = existsSync(join(deps.cwd, 'tsconfig.json'))
  const ext = ts ? 'ts' : 'js'
  const web = env === 'browser' || env === 'tauri'
  // Next.js without src/: keep files next to app/
  const base = !existsSync(join(deps.cwd, 'src')) && existsSync(join(deps.cwd, 'app')) ? 'anodb' : 'src/anodb'
  const files: string[] = []
  const write = (rel: string, content: string) => {
    const path = join(deps.cwd, rel)
    if (existsSync(path) && !flags.force) {
      p.log(`${m.skipped} ${rel}`)
      return
    }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
    files.push(rel)
    p.log(`${m.wrote} ${rel}`)
  }
  const imp = needsJsExtension(deps.cwd, ts) ? '.js' : ''
  const tables = prisma ? anodbTables(prisma.models) : null
  // NestJS: a global module instead of db.ts
  const appModule = env === 'node' && hasDep(deps.cwd, '@nestjs/core') ? findAppModule(deps.cwd) : null
  write(`${base}/schema.${ext}`, schemaTemplate(tables))
  if (appModule) write(`${base}/anodb.module.${ext}`, nestModuleTemplate(db, appId, net, imp))
  else write(`${base}/db.${ext}`, dbTemplate(env, appId, keyMode, net, ts, db, imp))
  if (prisma) {
    const rewritten = rewritePrismaSchema(prisma)
    if (rewritten !== prisma.source) {
      writeFileSync(join(deps.cwd, prisma.path), rewritten)
      files.push(prisma.path)
      p.log(`${m.wrote} ${prisma.path} ${m.prismaRewritten}`)
    }
    const changed = dropPrismaMigrate(deps.cwd)
    if (changed.length) p.log(m.prismaScripts(changed.join(', ')))
  }
  const providerFile = `${base}/provider.${ts ? 'tsx' : 'jsx'}`
  if (framework === 'react' && env !== 'node') write(providerFile, reactTemplate(ts, keyMode))
  if (envVars) {
    writeEnv(join(deps.cwd, '.env'), envVars)
    files.push('.env')
    p.log(`${m.wrote} .env`)
    if (ensureGitignore(join(deps.cwd, '.gitignore'))) p.log(m.gitignore)
  }
  if (db === 'pglite' && env === 'node' && ensureIgnored(join(deps.cwd, '.gitignore'), `${PGLITE_DIR}/`)) p.log(m.pgliteIgnored)

  // ⑦ install
  const packages = packagesFor(env, db, ts)
  const doInstall = await ask(flags.install, () => p.confirm(`${m.install} (${packages.join(' ')})`, true), false)
  if (doInstall) {
    const pm = detectPackageManager(deps.cwd)
    p.log(`${m.installing} ${pm} ${packages.join(' ')}`)
    await (deps.install ?? installPackages)(pm, packages, deps.cwd)
  }

  // ⑧ browser assets: sql.js served from <public>/anodb, refreshed on every install
  if (web) {
    const out = (deps.copyAssets ?? copySqlJsAssets)(deps.cwd)
    if (out) p.log(`${m.wrote} ${out}/ (${ASSET_FILES.join(', ')})`)
    else p.log(m.assetsLater)
    if (addPostinstall(deps.cwd)) p.log(m.postinstall)
    if (ensureIgnored(join(deps.cwd, '.gitignore'), `${publicDir(deps.cwd)}/anodb/`)) p.log(m.assetsIgnored)
  }

  // ⑧' PostgreSQL: create the database, regenerate Prisma Client, copy the rows
  let createdDatabase = false
  let imported: Record<string, number> | undefined
  if (db === 'postgres' && databaseUrl) {
    const pgMod = await loadPg(deps.cwd)
    if (!pgMod) p.log(m.pgMissing)
    else {
      createdDatabase = await ensureDatabase(pgMod, databaseUrl, p, m)
      if (prisma && importData && previousUrl && envVars && tables) {
        try {
          imported = await importRows(pgMod, { from: previousUrl, to: databaseUrl, appId, tables, prisma, env: envVars })
          for (const [t, n] of Object.entries(imported)) p.log(m.imported(t, n))
        } catch (e) {
          p.log(m.importFailed((e as Error).message))
        }
      }
    }
  }
  if (prisma) {
    try {
      await (deps.runPrisma ?? runPrismaCli)(['generate'], deps.cwd)
      p.log(m.prismaGenerated)
    } catch (e) {
      p.log(m.prismaGenerateFailed((e as Error).message))
    }
  }

  // ⑨ wire <DBProvider> into the app
  let wired: string | null = null
  if (appModule && files.includes(`${base}/anodb.module.${ext}`)) {
    const doWire = await ask(flags.wire, () => p.confirm(m.wireNest(appModule), true), true)
    if (doWire) {
      const from = importPath(appModule, `${base}/anodb.module.${ext}`) + imp
      wired = wireNestModule(deps.cwd, appModule, from) ? appModule : null
      p.log(wired ? `${m.wiredNest} ${wired}` : m.wireNestManual)
    }
  }
  if (framework === 'react' && web && files.includes(providerFile)) {
    const doWire = await ask(flags.wire, () => p.confirm(m.wire, true), true)
    if (doWire) {
      wired = wireProvider(deps.cwd, providerFile)
      p.log(wired ? `${m.wired} ${wired}` : m.wireManual)
    }
  }

  if (recoveryKey) {
    p.log('')
    p.log(m.recoveryTitle)
    p.log(`  ${recoveryKey}`)
    p.log(m.recoveryHint)
  }
  p.log('')
  p.log(m.done)
  if (appModule) p.log(m.nextNest)
  else if (env === 'node') p.log(m.nextNode)
  else if (framework === 'react' && web) {
    if (!wired) p.log(m.nextWrap)
    p.log(m.nextReact)
  } else p.log(m.nextBrowser)
  if (db === 'pglite') p.log(m.nextPglite)
  if (db === 'postgres') p.log(m.nextPostgres)
  if (prisma) {
    p.log(m.nextPrisma)
    const dropped = droppedFields(prisma.models)
    if (dropped.length) p.log(m.nextPrismaDropped(dropped.join(', ')))
  }
  return {
    env,
    framework,
    db,
    appId,
    files,
    recoveryKey,
    packages,
    wired,
    ...(db === 'postgres' ? { createdDatabase } : {}),
    ...(prisma ? { prismaModels: prisma.models.map((x) => x.name) } : {}),
    ...(imported ? { imported } : {}),
  }
}

/** `postgres://user:secret@host/db` → `postgres://user:***@host/db` (for messages). */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url)
    if (u.password) u.password = '***'
    return u.toString()
  } catch {
    return url
  }
}

function dropPrismaMigrate(cwd: string): string[] {
  const path = join(cwd, 'package.json')
  if (!existsSync(path)) return []
  const raw = readFileSync(path, 'utf8')
  const pkg = JSON.parse(raw) as PackageJson
  if (!pkg.scripts) return []
  const { scripts, changed } = withoutPrismaMigrate(pkg.scripts)
  if (changed.length === 0) return []
  pkg.scripts = scripts
  const indent = /^(\s+)"/m.exec(raw)?.[1] ?? '  '
  writeFileSync(path, `${JSON.stringify(pkg, null, indent)}\n`)
  return changed
}

interface PgPool {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>
  end(): Promise<void>
}
type PgModule = { Pool: new (opts: { connectionString: string; connectionTimeoutMillis?: number }) => PgPool }

/** node-postgres from the project (installed by init), else the one next to anoDB. */
async function loadPg(cwd: string): Promise<PgModule | null> {
  try {
    const mod = createRequire(join(cwd, 'package.json'))('pg')
    return (mod.default ?? mod) as PgModule
  } catch {}
  try {
    const name = 'pg'
    const mod = (await import(name)) as { default?: PgModule } & PgModule
    return mod.default ?? mod
  } catch {
    return null
  }
}

/** Create the database when it does not exist yet. Returns whether it was created. */
async function ensureDatabase(pg: PgModule, url: string, p: Prompter, m: Messages): Promise<boolean> {
  let name: string
  let admin: string
  try {
    ;({ name, admin } = splitDatabaseUrl(url))
  } catch {
    return false
  }
  if (!name) return false
  const pool = new pg.Pool({ connectionString: admin, connectionTimeoutMillis: 5000 })
  try {
    const { rows } = await pool.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])
    if (rows.length > 0) return false
    await pool.query(`CREATE DATABASE ${quoteIdent(name)}`)
    p.log(m.dbCreated(name))
    return true
  } catch (e) {
    p.log(m.dbCreateFailed(name, (e as Error).message))
    return false
  } finally {
    await pool.end()
  }
}

/**
 * Copy each model's rows from the previous database. anoDB opens once with the new keys and creates
 * its tables; the rows go in as plain INSERTs (as Prisma would write them) and anoDB commits them
 * before closing. Rows keep their ids; createdAt becomes the time of the copy.
 */
async function importRows(
  pg: PgModule,
  o: {
    from: string
    to: string
    appId: string
    tables: Record<string, Record<string, ColumnType>>
    prisma: PrismaSchema
    env: Record<string, string>
  },
): Promise<Record<string, number>> {
  const [{ createAnoDB }, { pgDriver }, { envKeyStore }] = await Promise.all([import('../anodb.js'), import('../drivers/pg.js'), import('../keystore/env.js')])
  const db = await createAnoDB({
    appId: o.appId,
    schema: o.tables,
    driver: pgDriver(new pg.Pool({ connectionString: o.to }) as never),
    keyStore: envKeyStore(o.env),
    relays: [],
  })
  const rejected: string[] = []
  db.onError((e) => {
    if (e.code === 'rejected-write') rejected.push(e.message)
  })
  const from = new pg.Pool({ connectionString: o.from })
  const to = new pg.Pool({ connectionString: o.to })
  const counts: Record<string, number> = {}
  try {
    for (const model of o.prisma.models) {
      if (model.adopted) continue
      const cols = model.fields.filter((f) => f.anodb)
      const ids = model.fields.filter((f) => f.id)
      const idField = ids.length === 1 ? ids[0]! : null
      const select = [...(idField ? [`${quoteIdent(idField.column)}::text AS "__anodb_id"`] : []), ...cols.map((c) => quoteIdent(c.column))]
      if (select.length === 0) continue
      let rows: Array<Record<string, unknown>>
      try {
        rows = (await from.query(`SELECT ${select.join(', ')} FROM ${quoteIdent(model.table)}`)).rows
      } catch {
        continue // no such table in the previous database
      }
      const names = [...(idField ? ['id'] : []), ...cols.map((c) => c.column)].map(quoteIdent)
      for (const r of rows) {
        const values = [...(idField ? [r.__anodb_id] : []), ...cols.map((c) => toColumn(r[c.column], c.anodb!))]
        await to.query(`INSERT INTO ${quoteIdent(model.table)} (${names.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')})`, values)
      }
      counts[model.table] = rows.length
    }
    await db.syncExternalWrites()
  } finally {
    await Promise.all([from.end(), to.end()])
    await db.close()
  }
  if (rejected.length) throw new Error(rejected.join('; '))
  return counts
}

function toColumn(v: unknown, type: ColumnType): unknown {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return v.toISOString()
  if (type === 'json') return JSON.stringify(v)
  return v
}

function runPrismaCli(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['--no-install', 'prisma', ...args], { cwd, stdio: 'inherit', shell: process.platform === 'win32' })
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`prisma ${args.join(' ')} exited with ${code}`))))
    child.on('error', reject)
  })
}

function writeEnv(path: string, vars: Record<string, string>): void {
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((l) => !Object.keys(vars).some((k) => l.startsWith(`${k}=`))) : []
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  for (const [k, v] of Object.entries(vars)) lines.push(`${k}=${v}`)
  writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 })
}

function ensureGitignore(path: string): boolean {
  const content = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (content.split('\n').some((l) => l.trim() === '.env' || l.trim() === '.env*' || l.trim() === '*.env')) return false
  writeFileSync(path, `${content}${content && !content.endsWith('\n') ? '\n' : ''}.env\n`)
  return true
}

export function reactTemplate(ts: boolean, keyMode: KeyMode = 'stored'): string {
  const recovery = keyMode === 'recovery'
  return `'use client'
import { useEffect, useState${ts ? ', type ReactNode' : ''} } from 'react'
import { AnoDBProvider } from '@anodb/core/react'
import { openDB } from './db${ts ? '' : '.js'}'

// Wrap your app: <DBProvider><App /></DBProvider>. Then in any component:
//   const todos = useQuery((db) => db.selectFrom('todo').selectAll(), [])
//   await db.insertInto('todo').values({ title: 'Milk', done: false }).execute()   // const db = useAnoDB()
// Ready-made sharing UI: <PairDevice />, <DeviceList />, <AddMember space={id} />, <Invitations />, <Members space={id} />
export function DBProvider({ children, fallback = null }${ts ? ': { children: ReactNode; fallback?: ReactNode }' : ''}) {
  const [db, setDb] = useState${ts ? '<Awaited<ReturnType<typeof openDB>> | null>' : ''}(null)
  const [error, setError] = useState${ts ? '<Error | null>' : ''}(null)
  useEffect(() => {
    openDB(${recovery ? "{ onRecoveryKey: (key) => alert(`Save this recovery key somewhere safe. It will not be shown again:\\n\\n${key}`) }" : ''}).then(setDb, setError)
  }, [])
  if (error) {
    const code = (error${ts ? ' as { code?: string }' : ''}).code
    return <p>{code === 'tab-locked' ? error.message : \`Could not open the database: \${error.message}\`}</p>
  }
  if (!db) return fallback
  return <AnoDBProvider db={db}>{children}</AnoDBProvider>
}
`
}

export function schemaTemplate(tables: Record<string, Record<string, string>> | null = null): string {
  const body = tables
    ? Object.entries(tables)
        .map(([t, cols]) => `  ${ident(t)}: { ${Object.entries(cols).map(([c, ty]) => `${ident(c)}: '${ty}'`).join(', ')} },`)
        .join('\n')
    : "  todo: { title: 'text', done: 'boolean' },"
  return `import { defineSchema } from '@anodb/core'

// Each table automatically gets: id, space, createdAt, updatedAt, createdBy, updatedBy.
// Column types: 'text' | 'integer' | 'real' | 'boolean' | 'json'
// Rows go to your personal space by default (encrypted, only your devices).
// Share with db.createSpace() + invitations. Only the creator may edit a row: owned({ ... }).
export const schema = defineSchema({
${body}
})
`
}

const ident = (s: string) => (/^[A-Za-z_$][\w$]*$/.test(s) ? s : JSON.stringify(s))

export function dbTemplate(
  env: Env,
  appId: string,
  keyMode: KeyMode,
  relays: string[] | NetOptions | null,
  ts: boolean,
  db: Database = 'sqlite',
  importExt: string = ts ? '' : '.js',
): string {
  const relayLine = netLines(relays, '  ')
  const relayLineFn = netLines(relays, '    ')
  const schemaImport = `import { schema } from './schema${importExt}'`
  const id = JSON.stringify(appId)
  const optsType = ts ? ': { onRecoveryKey?: (key: string) => void }' : ''
  const takesOpts = keyMode === 'recovery'
  const pglite = db === 'pglite' && supportsPglite(env)
  if (env === 'node' && db === 'postgres') {
    return `import pg from 'pg'
import { createAnoDB, pgDriver } from '@anodb/core'
${schemaImport}

// anoDB's tables live in your PostgreSQL server (ANODB_DATABASE_URL in .env). They are ordinary
// Postgres tables: Prisma, TypeORM, Drizzle or psql can read them, and their writes to them are synced
// as well. anoDB refuses to start if a table of the same name already exists that it did not create.
export const pool = new pg.Pool({ connectionString: process.env.ANODB_DATABASE_URL ?? process.env.DATABASE_URL })

// Keys come from .env (ANODB_DEVICE_KEY / ANODB_DELEGATION), written by \`npx @anodb/cli init\`.
export const db = await createAnoDB({
  appId: process.env.ANODB_APP_ID ?? ${id},
  schema,
  driver: pgDriver(pool),${relayLine}
})
`
  }
  if (env === 'node' && pglite) {
    return `import { PGlite } from '${PGLITE_PACKAGE}'
import { createAnoDB, pgliteDriver } from '@anodb/core'
${schemaImport}

// Postgres (PGlite) stored in ./${PGLITE_DIR}. The tables are ordinary Postgres tables: share \`pg\`
// with Prisma / Drizzle (e.g. pglite-prisma-adapter) and their writes to them are synced as well.
export const pg = await PGlite.create(process.env.ANODB_PGLITE_DIR ?? '${PGLITE_DIR}')

// Keys come from .env (ANODB_DEVICE_KEY / ANODB_DELEGATION), written by \`npx @anodb/cli init\`.
export const db = await createAnoDB({
  appId: process.env.ANODB_APP_ID ?? ${id},
  schema,
  driver: pgliteDriver(pg),${relayLine}
})
`
  }
  if (env === 'node') {
    return `import { createAnoDB } from '@anodb/core'
import { nodeSqlite } from '@anodb/core/node'
${schemaImport}

// Keys come from .env (ANODB_DEVICE_KEY / ANODB_DELEGATION), written by \`npx @anodb/cli init\`.
export const db = await createAnoDB({
  appId: process.env.ANODB_APP_ID ?? ${id},
  schema,
  driver: nodeSqlite(process.env.ANODB_FILE ?? 'anodb.sqlite'),${relayLine}
})
`
  }
  if (env === 'electron') {
    const imports = pglite
      ? `import { PGlite } from '${PGLITE_PACKAGE}'
import { createAnoDB, electronKeyStore, pgliteDriver } from '@anodb/core'`
      : `import { createAnoDB, electronKeyStore } from '@anodb/core'
import { nodeSqlite } from '@anodb/core/node'`
    const driver = pglite ? "pgliteDriver(await PGlite.create(join(dir, 'pgdata')))" : "nodeSqlite(join(dir, 'db.sqlite'))"
    return `// Run in the Electron main process.
import { app, safeStorage } from 'electron'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
${imports}
${schemaImport}

const dir = join(app.getPath('userData'), 'anodb')

export async function openDB(${takesOpts ? `opts${optsType} = {}` : ''}) {
  await mkdir(dir, { recursive: true })
  return createAnoDB({
    appId: ${id},
    schema,
    driver: ${driver},
    keyStore: electronKeyStore(safeStorage, {
      read: (n) => readFile(join(dir, n)).then((b) => new Uint8Array(b)).catch(() => null),
      write: (n, d) => writeFile(join(dir, n), d, { mode: 0o600 }),
      remove: (n) => rm(join(dir, n), { force: true }),
    }),${keyOptions(keyMode, ts)}${relayLineFn}
  })
}
`
  }
  if (env === 'expo') {
    return `import { openDatabaseSync } from 'expo-sqlite'
import * as SecureStore from 'expo-secure-store'
import { createAnoDB, expoSqliteDriver, secureStorageKeyStore } from '@anodb/core'
${schemaImport}

export async function openDB(${takesOpts ? `opts${optsType} = {}` : ''}) {
  return createAnoDB({
    appId: ${id},
    schema,
    driver: expoSqliteDriver(openDatabaseSync('anodb.db')),
    keyStore: secureStorageKeyStore({
      getItem: (k) => SecureStore.getItemAsync(k),
      setItem: (k, v) => SecureStore.setItemAsync(k, v),
      deleteItem: (k) => SecureStore.deleteItemAsync(k),
    }),${keyOptions(keyMode, ts)}${relayLineFn}
  })
}
`
  }
  return `import { browserDriver, createAnoDB${keyMode === 'signer' ? ', nip07Signer' : ''} } from '@anodb/core'
${schemaImport}

let opening${ts ? ': ReturnType<typeof open> | null' : ''} = null

/**
 * Opens the database once per page. Keys are generated on each user's device on first launch and
 * kept encrypted in IndexedDB; sql.js is loaded from /anodb (copied there by \`anodb assets\`).
 */
export function openDB(${takesOpts ? `opts${optsType} = {}` : ''}) {
  opening ??= open(${takesOpts ? 'opts' : ''}).catch((e) => {
    opening = null
    throw e
  })
  return opening
}

async function open(${takesOpts ? `opts${optsType}` : ''}) {
  return createAnoDB({
    appId: ${id},
    schema,
    driver: await browserDriver({ name: ${id} }),${keyOptions(keyMode, ts)}${relayLineFn}
  })
}
`
}

function keyOptions(mode: KeyMode, ts: boolean): string {
  if (mode === 'recovery') {
    return `
    // The identity key is NOT stored on the device: show it to the user once (first launch only).
    identity: 'recovery',
    onRecoveryKey: opts.onRecoveryKey ?? (() => { throw new Error('pass onRecoveryKey to openDB()') }),`
  }
  if (mode === 'signer') {
    return `
    // Use a NIP-07 extension when present (identity operations only; writes never need it).
    signer: ${ts ? '(globalThis as { nostr?: unknown })' : 'globalThis'}.nostr ? nip07Signer() : undefined,`
  }
  return ''
}

/** Publish a throwaway envelope and read it back. */
export async function checkRelay(url: string): Promise<boolean> {
  const pool = new RelayPool([url], { publishTimeoutMs: 6000, connectTimeoutMs: 6000 })
  try {
    pool.connect()
    const ev = signWith(generateSecretKey(), {
      kind: WRAP_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [[TAG, bytesToHex(generateSecretKey()).slice(0, 32)]],
      content: 'anodb relay check',
    })
    // Wait for the connection (a no-op query), then publish.
    await pool.query([{ ids: ['0'.repeat(64)] }], { relays: [url], timeoutMs: 6000 })
    const res = (await pool.publish(ev)).get(normalizeRelayUrl(url))
    if (res?.outcome !== 'ok') return false
    const got = await pool.query([{ ids: [ev.id] }], { relays: [url], timeoutMs: 6000 })
    return got.some((e) => e.id === ev.id)
  } catch {
    return false
  } finally {
    pool.close()
  }
}

function installPackages(pm: string, pkgs: string[], cwd: string): Promise<void> {
  const args = pm === 'npm' ? ['install', ...pkgs] : ['add', ...pkgs]
  return new Promise((resolve, reject) => {
    const child = spawn(pm, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' })
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${pm} exited with ${code}`))))
    child.on('error', reject)
  })
}

export function terminalPrompter(): Prompter {
  const interactive = process.stdin.isTTY === true && typeof process.stdin.setRawMode === 'function'
  // In a terminal, one readline interface per question: a live interface would also take the
  // arrow keys of `select` (history navigation) and redraw its own line. Piped input keeps one
  // interface, which buffers the lines that arrive ahead of their question.
  let shared: ReturnType<typeof createInterface> | undefined
  const question = async (q: string): Promise<string> => {
    if (!interactive) {
      if (!shared) {
        const rl = createInterface({ input: process.stdin, output: process.stdout })
        process.once('exit', () => rl.close())
        shared = rl
      }
      return shared.question(q)
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await rl.question(q)
    } finally {
      rl.close()
    }
  }
  return {
    async select(q, choices, defaultIndex) {
      if (interactive) {
        try {
          const i = await selectWithKeys(process.stdin, process.stdout, q, choices.map((c) => c.label), defaultIndex)
          return choices[i]!.value
        } catch (e) {
          if ((e as Error).name === 'AbortError') process.exit(130)
          throw e
        }
      }
      // Not a terminal (piped input, CI): numbered choices.
      console.log(`\n? ${q}`)
      choices.forEach((c, i) => console.log(`  ${i === defaultIndex ? '❯' : ' '} ${i + 1}. ${c.label}`))
      for (;;) {
        const a = (await question(`  [${defaultIndex + 1}] `)).trim()
        if (a === '') return choices[defaultIndex]!.value
        const n = Number(a)
        if (Number.isInteger(n) && n >= 1 && n <= choices.length) return choices[n - 1]!.value
      }
    },
    async input(q, defaultValue) {
      const a = (await question(`\n? ${q}${defaultValue ? ` (${defaultValue})` : ''}: `)).trim()
      return a || defaultValue
    },
    async confirm(q, defaultValue) {
      const a = (await question(`\n? ${q} ${defaultValue ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase()
      return a === '' ? defaultValue : a.startsWith('y')
    },
    log: (line) => console.log(line),
  }
}
