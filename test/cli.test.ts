import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type Prompter, copySqlJsAssets, detectDatabase, detectEnv, needsJsExtension, runInit, wireProvider } from '../src/cli/init.js'
import { wireNestModule } from '../src/cli/nest.js'
import { anodbTables, droppedFields, parsePrismaSchema, rewritePrismaSchema, siblingDatabaseUrl, withoutPrismaMigrate } from '../src/cli/prisma.js'
import { PGlite } from '@electric-sql/pglite'
import { createAnoDB, defineSchema, pgDriver, pgliteDriver } from '../src/index.js'
import { envKeyStore } from '../src/keystore/env.js'
import { nodeSqlite } from '../src/node.js'
import { TEST_PG_URL, freshPgDatabase, onCleanup, pgPool } from './helpers/setup.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'anodb-init-'))

async function reachable(url: string): Promise<boolean> {
  const { default: pg } = await import('pg')
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 })
  try {
    await c.connect()
    await c.end()
    return true
  } catch {
    return false
  }
}
const pgUp = await reachable(TEST_PG_URL)

/** Scripted prompter: answers questions in order and records the output. */
function scripted(answers: unknown[]) {
  const log: string[] = []
  const questions: string[] = []
  const next = (q: string) => {
    questions.push(q)
    if (answers.length === 0) throw new Error(`unexpected question: ${q}`)
    return answers.shift()
  }
  const p: Prompter = {
    // a number picks that choice, null takes the default, anything else is the value itself
    select: async (q, choices, defaultIndex) => {
      const a = next(q)
      if (a === null) return choices[defaultIndex]!.value
      return typeof a === 'number' ? choices[a]!.value : (a as never)
    },
    input: async (q, d) => (next(q) as string) || d,
    confirm: async (q) => next(q) as boolean,
    log: (l) => log.push(l),
  }
  return { p, log, questions }
}

describe('anodb init', () => {
  it('can deploy your own Cloudflare relay (and R2 file storage) and writes it into db.ts', async () => {
    const cwd = tmp()
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'my-bot' }))
    writeFileSync(join(cwd, 'tsconfig.json'), '{}')
    const deploys: Array<{ blobs: boolean; cwd: string }> = []
    const deployRelay = async (o: { blobs: boolean; cwd: string }) => {
      deploys.push({ blobs: o.blobs, cwd: o.cwd })
      return { name: 'anodb-relay', url: 'wss://anodb-relay.alice.workers.dev', blobs: { bucket: 'anodb-relay-blobs', uploadPath: '/u/abc' }, blobUrl: 'https://anodb-relay.alice.workers.dev/u/abc' }
    }
    // lang=en, env=node(4), db=SQLite(0), appId, new identity(0), device name, relays=Cloudflare(1), files on R2: yes, no check, no install
    const s = scripted([1, 4, 0, 'my-bot', 0, 'bot-1', 1, true, false, false])
    await runInit({}, { cwd, prompter: s.p, env: { LANG: 'en_US.UTF-8' }, deployRelay })
    expect(deploys).toEqual([{ blobs: true, cwd }])
    const dbTs = readFileSync(join(cwd, 'src/anodb/db.ts'), 'utf8')
    expect(dbTs).toContain('relays: ["wss://anodb-relay.alice.workers.dev"],\n  autoRelays: true,')
    expect(dbTs).toContain('blobServers: ["https://anodb-relay.alice.workers.dev/u/abc"],')
    expect(dbTs).toContain('driver: nodeSqlite(')

    // Flags: --relays cloudflare (no prompt for files with --yes: off), deploy failing falls back to automatic relays.
    const cwd2 = tmp()
    writeFileSync(join(cwd2, 'package.json'), JSON.stringify({ name: 'bot2' }))
    const s2 = scripted([])
    let asked: boolean | null = null
    await runInit(
      { yes: true, lang: 'en', env: 'node', relays: ['cloudflare'], install: false },
      {
        cwd: cwd2,
        prompter: s2.p,
        deployRelay: async (o) => {
          asked = o.blobs
          throw new Error('wrangler failed (exit code 1)')
        },
      },
    )
    expect(asked).toBe(false)
    expect(s2.log.join('\n')).toContain('Could not deploy the relay: wrangler failed (exit code 1)')
    const db2 = readFileSync(join(cwd2, 'src/anodb/db.js'), 'utf8')
    expect(db2).not.toContain('relays:')
    expect(db2).not.toContain('blobServers')
  })

  it('asks the language first and then speaks it (interactive, Node)', async () => {
    const cwd = tmp()
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'my-bot' }))
    // lang=ja, env=node(4), db=SQLite(0), appId, new identity(0), device name, default relays(0), no check, no install
    const s = scripted([0, 4, 0, 'my-bot', 0, 'bot-1', 0, false, false])
    const res = await runInit({}, { cwd, prompter: s.p, env: { LANG: 'en_US.UTF-8' } })
    expect(s.questions[0]).toBe('Language / 言語')
    expect(s.questions[1]).toBe('実行環境は？')
    expect(s.questions[2]).toBe('データベースは？')
    expect(res).toMatchObject({ env: 'node', db: 'sqlite', appId: 'my-bot' })
    expect(res.recoveryKey).toMatch(/^nsec1/)
    expect(s.log.join('\n')).toContain(res.recoveryKey!)

    // .env holds device key + delegation, never the identity key; .gitignore protects it
    const dotenv = readFileSync(join(cwd, '.env'), 'utf8')
    expect(dotenv).toMatch(/^ANODB_DEVICE_KEY=nsec1/m)
    expect(dotenv).toMatch(/^ANODB_DELEGATION=/m)
    expect(dotenv).not.toContain(res.recoveryKey!)
    expect(readFileSync(join(cwd, '.gitignore'), 'utf8')).toContain('.env')

    // the generated keys actually open a database
    const vars = Object.fromEntries(dotenv.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
    const db = await createAnoDB({
      appId: vars.ANODB_APP_ID!,
      schema: defineSchema({ t: { a: 'text' } }),
      driver: nodeSqlite(':memory:'),
      keyStore: envKeyStore(vars),
      relays: [],
    })
    onCleanup(() => db.close())
    await db.insertInto('t').values({ a: 'hello' }).execute()
    expect(() => db.exportIdentityKey()).toThrow(/not stored/)
    expect(readFileSync(join(cwd, 'src/anodb/db.js'), 'utf8')).toContain("from '@anodb/core/node'")
  })

  it('never creates keys for browser apps and honours flags non-interactively', async () => {
    const cwd = tmp()
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'web', dependencies: { react: '1', 'react-dom': '1', vite: '1' } }))
    writeFileSync(join(cwd, 'tsconfig.json'), '{}')
    expect(detectEnv(cwd)).toEqual({ env: 'browser', framework: 'react' })
    const installs: string[][] = []
    const s = scripted([])
    const res = await runInit(
      { yes: true, lang: 'en', keys: 'recovery', relays: ['wss://relay.example'], install: true },
      { cwd, prompter: s.p, install: async (pm, pkgs) => void installs.push([pm, ...pkgs]), copyAssets: () => 'public/anodb' },
    )
    expect(res).toMatchObject({ env: 'browser', framework: 'react', recoveryKey: null })
    expect(res.files).toEqual(['src/anodb/schema.ts', 'src/anodb/db.ts', 'src/anodb/provider.tsx'])
    expect(readFileSync(join(cwd, 'src/anodb/provider.tsx'), 'utf8')).toContain("from '@anodb/core/react'")
    const dbTs = readFileSync(join(cwd, 'src/anodb/db.ts'), 'utf8')
    expect(dbTs).toContain("identity: 'recovery'")
    expect(dbTs).toContain('wss://relay.example')
    expect(dbTs).toContain('browserDriver({ name: "web" })')
    expect(installs).toEqual([['npm', '@anodb/core', 'sql.js']])
    expect(() => readFileSync(join(cwd, '.env'))).toThrow()
    // assets stay in sync on every install, and are not committed
    expect(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts.postinstall).toBe('anodb assets')
    expect(readFileSync(join(cwd, '.gitignore'), 'utf8')).toContain('public/anodb/')
    expect(s.log.join('\n')).toContain('public/anodb/')
  })

  it('wires <DBProvider> into a Next.js layout', async () => {
    const cwd = tmp()
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'next-app', scripts: { postinstall: 'echo hi' }, dependencies: { next: '16', react: '19', 'react-dom': '19' } }))
    writeFileSync(join(cwd, 'tsconfig.json'), '{}')
    mkdirSync(join(cwd, 'src/app'), { recursive: true })
    writeFileSync(
      join(cwd, 'src/app/layout.tsx'),
      `import type { Metadata } from "next";\nimport "./globals.css";\n\nexport default function RootLayout({ children }: { children: React.ReactNode }) {\n  return (\n    <html lang="en">\n      <body>{children}</body>\n    </html>\n  );\n}\n`,
    )
    const res = await runInit({ yes: true, lang: 'en' }, { cwd, prompter: scripted([]).p, copyAssets: () => 'public/anodb' })
    expect(res.wired).toBe('src/app/layout.tsx')
    const layout = readFileSync(join(cwd, 'src/app/layout.tsx'), 'utf8')
    expect(layout).toContain(`import "./globals.css";\nimport { DBProvider } from '../anodb/provider'`)
    expect(layout).toContain('<body><DBProvider>{children}</DBProvider></body>')
    expect(readFileSync(join(cwd, 'src/anodb/provider.tsx'), 'utf8').startsWith("'use client'")).toBe(true)
    expect(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts.postinstall).toBe('echo hi && anodb assets')
    // idempotent
    expect(wireProvider(cwd, 'src/anodb/provider.tsx')).toBeNull()
  })

  it('wires a Vite main and leaves ambiguous files alone', () => {
    const cwd = tmp()
    mkdirSync(join(cwd, 'src'))
    writeFileSync(join(cwd, 'src/main.tsx'), `import { StrictMode } from 'react'\nimport {\n  createRoot,\n} from 'react-dom/client'\nimport App from './App.tsx'\n\ncreateRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)\n`)
    expect(wireProvider(cwd, 'src/anodb/provider.tsx')).toBe('src/main.tsx')
    const main = readFileSync(join(cwd, 'src/main.tsx'), 'utf8')
    expect(main).toContain(`import App from './App.tsx'\nimport { DBProvider } from './anodb/provider'`)
    expect(main).toContain('<StrictMode><DBProvider><App /></DBProvider></StrictMode>')

    const other = tmp()
    mkdirSync(join(other, 'src'))
    writeFileSync(join(other, 'src/main.tsx'), '<App /> <App />')
    expect(wireProvider(other, 'src/anodb/provider.tsx')).toBeNull()
  })

  it('copies the sql.js assets into the public folder', () => {
    const cwd = tmp()
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'kit', devDependencies: { '@sveltejs/kit': '2' } }))
    expect(copySqlJsAssets(cwd)).toBeNull()
    mkdirSync(join(cwd, 'node_modules/sql.js/dist'), { recursive: true })
    writeFileSync(join(cwd, 'node_modules/sql.js/package.json'), JSON.stringify({ name: 'sql.js', main: 'dist/sql-wasm.js', exports: { '.': './dist/sql-wasm.js', './dist/*': './dist/*' } }))
    writeFileSync(join(cwd, 'node_modules/sql.js/dist/sql-wasm.js'), '// js')
    writeFileSync(join(cwd, 'node_modules/sql.js/dist/sql-wasm.wasm'), 'wasm')
    expect(copySqlJsAssets(cwd)).toBe('static/anodb')
    expect(existsSync(join(cwd, 'static/anodb/sql-wasm.wasm'))).toBe(true)
  })

  it('runs the relay check and reports each relay', async () => {
    const cwd = tmp()
    const s = scripted([])
    await runInit(
      { yes: true, lang: 'ja', env: 'expo', check: true, relays: ['wss://good.example', 'wss://bad.example'] },
      { cwd, prompter: s.p, checkRelay: async (u) => u.includes('good') },
    )
    const out = s.log.join('\n')
    expect(out).toMatch(/✔ wss:\/\/good\.example/)
    expect(out).toMatch(/✖ wss:\/\/bad\.example/)
    expect(readFileSync(join(cwd, 'src/anodb/db.js'), 'utf8')).toContain('expo-secure-store')
  })

  it('sets up PGlite (Postgres) for a Node server', async () => {
    const cwd = tmp()
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'api' }))
    writeFileSync(join(cwd, 'tsconfig.json'), '{}')
    const installs: string[][] = []
    const s = scripted([])
    const res = await runInit(
      { yes: true, lang: 'en', env: 'node', db: 'pglite', install: true },
      { cwd, prompter: s.p, install: async (pm, pkgs) => void installs.push([pm, ...pkgs]) },
    )
    expect(res).toMatchObject({ env: 'node', db: 'pglite' })
    expect(installs).toEqual([['npm', '@anodb/core', '@electric-sql/pglite']])
    const dbTs = readFileSync(join(cwd, 'src/anodb/db.ts'), 'utf8')
    expect(dbTs).toContain("import { PGlite } from '@electric-sql/pglite'")
    expect(dbTs).toContain('export const pg = await PGlite.create(')
    expect(dbTs).toContain('driver: pgliteDriver(pg)')
    expect(dbTs).not.toContain('nodeSqlite')
    const ignore = readFileSync(join(cwd, '.gitignore'), 'utf8')
    expect(ignore).toContain('.env')
    expect(ignore).toContain('anodb-pgdata/')
    expect(s.log.join('\n')).toContain('Driver: PGlite (Postgres, WASM)')

    // the generated keys open a PGlite database
    const dotenv = readFileSync(join(cwd, '.env'), 'utf8')
    const vars = Object.fromEntries(dotenv.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
    const db = await createAnoDB({ appId: vars.ANODB_APP_ID!, schema: defineSchema({ t: { a: 'text' } }), driver: pgliteDriver(await PGlite.create()), keyStore: envKeyStore(vars), relays: [] })
    onCleanup(() => db.close())
    await db.insertInto('t').values({ a: 'hello' }).execute()
    expect(await db.selectFrom('t').select('a').execute()).toEqual([{ a: 'hello' }])
  })

  it('offers a PostgreSQL server by default when the project already uses Postgres tooling, reusing its DATABASE_URL', async () => {
    const cwd = tmp()
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'api', dependencies: { '@prisma/client': '6' } }))
    writeFileSync(join(cwd, '.env'), 'DATABASE_URL="postgres://app:secret@db.local:5432/app"\n')
    expect(detectDatabase(cwd)).toBe('postgres')
    expect(detectDatabase(cwd, 'electron')).toBe('pglite')
    // lang=en, env=node, db: default (detected), URL: default (from .env), …
    const s = scripted([1, 4, null, '', 'api', 0, 'server', 0, false, false])
    const res = await runInit({}, { cwd, prompter: s.p, env: {} })
    expect(s.questions[2]).toBe('Database?')
    expect(s.questions[3]).toBe('PostgreSQL connection URL?')
    expect(res.db).toBe('postgres')
    const dotenv = readFileSync(join(cwd, '.env'), 'utf8')
    expect(dotenv).toContain('DATABASE_URL="postgres://app:secret@db.local:5432/app"') // left as it was (no Prisma schema)
    // a database of its own on the same server
    expect(dotenv).toMatch(/^ANODB_DATABASE_URL=postgres:\/\/app:secret@db\.local:5432\/app_anodb$/m)
    expect(s.log.join('\n')).toContain('Could not create database app_anodb')
    // a project that uses PGlite keeps PGlite
    const lite = tmp()
    writeFileSync(join(lite, 'package.json'), JSON.stringify({ dependencies: { '@electric-sql/pglite': '0.5', pg: '8' } }))
    expect(detectDatabase(lite)).toBe('pglite')
  })

  it('sets up a PostgreSQL server (Docker) for a Node server, and the result opens', async () => {
    const cwd = tmp()
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'api' }))
    writeFileSync(join(cwd, 'tsconfig.json'), '{}')
    const installs: string[][] = []
    const s = scripted([])
    const url = 'postgres://app:app@127.0.0.1:5432/app'
    const res = await runInit(
      { yes: true, lang: 'en', env: 'node', db: 'postgres', databaseUrl: url, install: true },
      { cwd, prompter: s.p, install: async (pm, pkgs) => void installs.push([pm, ...pkgs]) },
    )
    expect(res).toMatchObject({ env: 'node', db: 'postgres' })
    expect(installs).toEqual([['npm', '@anodb/core', 'pg', '@types/pg']])
    const dbTs = readFileSync(join(cwd, 'src/anodb/db.ts'), 'utf8')
    expect(dbTs).toContain("import pg from 'pg'")
    expect(dbTs).toContain('new pg.Pool({ connectionString: process.env.ANODB_DATABASE_URL ?? process.env.DATABASE_URL })')
    expect(dbTs).toContain('driver: pgDriver(pool)')
    expect(dbTs).not.toMatch(/PGlite|nodeSqlite/)
    expect(s.log.join('\n')).toContain('Driver: PostgreSQL server (pg)')
    const dotenv = readFileSync(join(cwd, '.env'), 'utf8')
    expect(dotenv).toContain(`ANODB_DATABASE_URL=${url}`)
    expect(readFileSync(join(cwd, '.gitignore'), 'utf8')).toContain('.env')
    // JavaScript projects do not get @types/pg
    const js = tmp()
    const r2 = await runInit({ yes: true, lang: 'en', env: 'node', db: 'postgres', databaseUrl: url }, { cwd: js, prompter: scripted([]).p })
    expect(r2.packages).toEqual(['@anodb/core', 'pg'])
  })

  it.skipIf(!pgUp)('the generated keys open anoDB on the PostgreSQL server', async () => {
    const cwd = tmp()
    const dbUrl = await freshPgDatabase()
    await runInit({ yes: true, lang: 'en', env: 'node', db: 'postgres', databaseUrl: dbUrl }, { cwd, prompter: scripted([]).p })
    const dotenv = readFileSync(join(cwd, '.env'), 'utf8')
    const vars = Object.fromEntries(dotenv.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
    const db = await createAnoDB({
      appId: vars.ANODB_APP_ID!,
      schema: defineSchema({ t: { a: 'text' } }),
      driver: pgDriver(await pgPool(vars.ANODB_DATABASE_URL!), { close: false }),
      keyStore: envKeyStore(vars),
      relays: [],
    })
    onCleanup(() => db.close())
    await db.insertInto('t').values({ a: 'hello' }).execute()
    expect(await db.selectFrom('t').select('a').execute()).toEqual([{ a: 'hello' }])
  })

  it('PGlite in the Electron main process; other environments keep SQLite', async () => {
    const cwd = tmp()
    const res = await runInit({ yes: true, lang: 'en', env: 'electron', framework: 'react', db: 'pglite' }, { cwd, prompter: scripted([]).p })
    expect(res.packages).toEqual(['@anodb/core', '@electric-sql/pglite'])
    const dbJs = readFileSync(join(cwd, 'src/anodb/db.js'), 'utf8')
    expect(dbJs).toContain("pgliteDriver(await PGlite.create(join(dir, 'pgdata')))")
    expect(dbJs).toContain('electronKeyStore(safeStorage')

    const expo = tmp()
    const s = scripted([])
    const r2 = await runInit({ yes: true, lang: 'en', env: 'expo', db: 'pglite' }, { cwd: expo, prompter: s.p })
    expect(r2.db).toBe('sqlite')
    expect(s.log.join('\n')).toContain('only available for Node / Electron')
    expect(readFileSync(join(expo, 'src/anodb/db.js'), 'utf8')).toContain('expoSqliteDriver')

    // a PostgreSQL server is for Node servers only
    const desktop = tmp()
    const s3 = scripted([])
    const r3 = await runInit({ yes: true, lang: 'en', env: 'electron', db: 'postgres' }, { cwd: desktop, prompter: s3.p })
    expect(r3.db).toBe('sqlite')
    expect(s3.log.join('\n')).toContain('only available for Node; using SQLite')
    const s4 = scripted([])
    expect((await runInit({ yes: true, lang: 'en', env: 'expo', db: 'postgres' }, { cwd: tmp(), prompter: s4.p })).db).toBe('sqlite')
    expect(s4.log.join('\n')).toContain('only available for Node; using SQLite')
  })
})

const PRISMA_SCHEMA = `generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}

datasource db {
  provider = "postgresql"
}

enum Priority {
  LOW
  HIGH
}

model User {
  id    String @id @default(uuid()) @db.Uuid
  name  String
  todos Todo[]

  @@map("users")
}

model Todo {
  id        String   @id @default(dbgenerated("gen_random_uuid()")) @db.Uuid
  title     String   @db.VarChar(200)
  done      Boolean  @default(false)
  priority  Priority @default(LOW)
  dueAt     DateTime? @map("due_at")
  tags      String[]
  ownerId   String?  @db.Uuid
  owner     User?    @relation(fields: [ownerId], references: [id])
  createdAt DateTime @default(now()) @db.Timestamptz(6)
  updatedAt DateTime @default(now()) @updatedAt @db.Timestamptz(6)

  @@map("todos")
}
`

describe('anodb init: NestJS + Prisma on PostgreSQL', () => {
  it('reads Prisma models and rewrites them to anoDB table shape', () => {
    const parsed = parsePrismaSchema(PRISMA_SCHEMA)
    expect(parsed.models.map((m) => [m.name, m.table])).toEqual([
      ['User', 'users'],
      ['Todo', 'todos'],
    ])
    expect(anodbTables(parsed.models)).toEqual({
      users: { name: 'text' },
      todos: { title: 'text', done: 'boolean', priority: 'text', due_at: 'text', tags: 'json', ownerId: 'text' },
    })
    expect(droppedFields(parsed.models)).toEqual(['User.todos', 'Todo.owner'])
    const out = rewritePrismaSchema(parsed)
    expect(out).toContain('enum Priority') // untouched
    expect(out).toContain('generator client')
    expect(out).toMatch(/model Todo \{[\s\S]*dueAt\s+String\?\s+@map\("due_at"\)[\s\S]*tags\s+Json\?[\s\S]*createdAt\s+DateTime\?\s+@db\.Timestamptz[\s\S]*updatedAt\s+DateTime\s+@default\(dbgenerated\(\)\)\s+@db\.Timestamptz[\s\S]*@@id\(\[space, id\]\)\n {2}@@map\("todos"\)\n\}/)
    expect(out).not.toMatch(/@relation|Todo\[\]/)
    // running it again changes nothing, and the tables come out the same
    const again = parsePrismaSchema(out)
    expect(again.models.every((m) => m.adopted)).toBe(true)
    expect(rewritePrismaSchema(again)).toBe(out)
    expect(anodbTables(again.models)).toEqual(anodbTables(parsed.models))
  })

  it('drops prisma migrate from scripts and derives a sibling database URL', () => {
    expect(
      withoutPrismaMigrate({
        start: 'prisma migrate deploy && node dist/main.js',
        'start:dev': 'prisma migrate deploy && nest start --watch',
        'migrate:dev': 'prisma migrate dev',
        test: 'jest && prisma migrate deploy',
        build: 'nest build',
      }),
    ).toEqual({
      scripts: { start: 'node dist/main.js', 'start:dev': 'nest start --watch', test: 'jest', build: 'nest build' },
      changed: ['start', 'start:dev', 'migrate:dev', 'test'],
    })
    expect(siblingDatabaseUrl('postgresql://app:app@127.0.0.1:5432/app?schema=public')).toBe('postgresql://app:app@127.0.0.1:5432/app_anodb?schema=public')
    expect(siblingDatabaseUrl('postgres://localhost')).toBe('postgres://localhost/postgres_anodb')
  })

  it('adds AnodbModule to the AppModule imports', () => {
    const cwd = tmp()
    mkdirSync(join(cwd, 'src'))
    const file = 'src/app.module.ts'
    writeFileSync(
      join(cwd, file),
      `import { Module } from '@nestjs/common'\nimport { ConfigModule } from '@nestjs/config'\n\n@Module({\n  imports: [ConfigModule.forRoot({ isGlobal: true }), TodosModule],\n})\nexport class AppModule {}\n`,
    )
    expect(wireNestModule(cwd, file, './anodb/anodb.module.js')).toBe(true)
    const src = readFileSync(join(cwd, file), 'utf8')
    expect(src).toContain("import { ConfigModule } from '@nestjs/config'\nimport { AnodbModule } from './anodb/anodb.module.js'\n")
    expect(src).toContain('imports: [AnodbModule, ConfigModule.forRoot({ isGlobal: true }), TodosModule]')
    expect(wireNestModule(cwd, file, './anodb/anodb.module.js')).toBe(false) // already there
    writeFileSync(join(cwd, file), `import { Module } from '@nestjs/common'\n\n@Module({\n  controllers: [],\n})\nexport class AppModule {}\n`)
    expect(wireNestModule(cwd, file, './anodb/anodb.module')).toBe(true)
    expect(readFileSync(join(cwd, file), 'utf8')).toContain('@Module({\n  imports: [AnodbModule],\n  controllers: [],')
  })

  it('uses .js in imports only where TypeScript needs it', () => {
    const cwd = tmp()
    expect(needsJsExtension(cwd, false)).toBe(true)
    writeFileSync(join(cwd, 'tsconfig.json'), '{ "compilerOptions": { "module": "commonjs" } }')
    expect(needsJsExtension(cwd, true)).toBe(false)
    writeFileSync(join(cwd, 'tsconfig.json'), '{\n  // ESM\n  "compilerOptions": { "module": "NodeNext", "moduleResolution": "nodenext" }\n}')
    expect(needsJsExtension(cwd, true)).toBe(true)
  })

  it.skipIf(!pgUp)('answering the questions moves the app: database, keys, schema, module, Prisma and data', async () => {
    const { default: pg } = await import('pg')
    const oldUrl = await freshPgDatabase()
    const old = new pg.Pool({ connectionString: oldUrl })
    await old.query(`CREATE TYPE "Priority" AS ENUM ('LOW', 'HIGH');
      CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL);
      CREATE TABLE todos (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title varchar(200) NOT NULL, done boolean NOT NULL DEFAULT false,
        priority "Priority" NOT NULL DEFAULT 'LOW', due_at timestamptz, tags text[] NOT NULL DEFAULT '{}', "ownerId" uuid REFERENCES users(id),
        "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now());`)
    const { rows: users } = await old.query(`INSERT INTO users (name) VALUES ('sho') RETURNING id`)
    await old.query(`INSERT INTO todos (title, done, priority, due_at, tags, "ownerId") VALUES ('milk', false, 'HIGH', '2026-12-01T09:00:00Z', '{shop,food}', $1), ('eggs', true, 'LOW', NULL, '{}', NULL)`, [users[0].id])
    await old.end()
    const newUrl = siblingDatabaseUrl(oldUrl)
    onCleanup(async () => {
      const admin = new pg.Client({ connectionString: TEST_PG_URL })
      await admin.connect()
      await admin.query(`DROP DATABASE IF EXISTS "${new URL(newUrl).pathname.slice(1)}" WITH (FORCE)`)
      await admin.end()
    })

    const cwd = tmp()
    mkdirSync(join(cwd, 'prisma'))
    mkdirSync(join(cwd, 'src'))
    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify(
        {
          name: 'nest-api',
          type: 'module',
          scripts: { start: 'prisma migrate deploy && node dist/main.js', 'migrate:dev': 'prisma migrate dev', build: 'nest build' },
          dependencies: { '@nestjs/core': '11', '@nestjs/common': '11', '@prisma/client': '7' },
          devDependencies: { prisma: '7' },
        },
        null,
        2,
      ),
    )
    writeFileSync(join(cwd, 'tsconfig.json'), '{ "compilerOptions": { "module": "nodenext", "moduleResolution": "nodenext" } }')
    writeFileSync(join(cwd, 'prisma.config.ts'), "export default defineConfig({ schema: 'prisma/schema.prisma' })\n")
    writeFileSync(join(cwd, 'prisma/schema.prisma'), PRISMA_SCHEMA)
    writeFileSync(join(cwd, 'src/app.module.ts'), `import { Module } from '@nestjs/common'\n\n@Module({\n  imports: [TodosModule],\n})\nexport class AppModule {}\n`)
    writeFileSync(join(cwd, '.env'), `PORT=3000\nDATABASE_URL=${oldUrl}\n`)

    const prismaRuns: string[][] = []
    // lang=en, env: default (node), db: default (postgres), URL: default (sibling), move Prisma models? yes,
    // copy data? yes, appId: default, key: new, device: default, relays: default, check: no, install: no, wire AppModule: yes
    const s = scripted([1, null, null, '', true, true, '', 0, '', 0, false, false, true])
    const res = await runInit({}, { cwd, prompter: s.p, env: {}, runPrisma: async (args) => void prismaRuns.push(args) })

    expect(res).toMatchObject({ env: 'node', db: 'postgres', createdDatabase: true, prismaModels: ['User', 'Todo'], imported: { users: 1, todos: 2 } })
    expect(res.wired).toBe('src/app.module.ts')
    expect(prismaRuns).toEqual([['generate']])
    expect(s.questions[4]).toMatch(/^Move the Prisma models \(User, Todo\) onto anoDB\?/)
    expect(s.questions[5]).toMatch(/^Copy the data from the current database \(postgres:\/\/app:\*\*\*@/)

    const env = Object.fromEntries(
      readFileSync(join(cwd, '.env'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
    expect(env.DATABASE_URL).toBe(newUrl)
    expect(env.ANODB_DATABASE_URL).toBe(newUrl)
    expect(env.ANODB_PREVIOUS_DATABASE_URL).toBe(oldUrl)
    expect(readFileSync(join(cwd, 'src/anodb/schema.ts'), 'utf8')).toContain(
      "  users: { name: 'text' },\n  todos: { title: 'text', done: 'boolean', priority: 'text', due_at: 'text', tags: 'json', ownerId: 'text' },",
    )
    const mod = readFileSync(join(cwd, 'src/anodb/anodb.module.ts'), 'utf8')
    expect(mod).toContain("import { schema } from './schema.js'")
    expect(mod).toContain('pgDriver(new pg.Pool({ connectionString: process.env.ANODB_DATABASE_URL }))')
    expect(existsSync(join(cwd, 'src/anodb/db.ts'))).toBe(false)
    expect(readFileSync(join(cwd, 'src/app.module.ts'), 'utf8')).toContain("import { AnodbModule } from './anodb/anodb.module.js'")
    expect(readFileSync(join(cwd, 'prisma/schema.prisma'), 'utf8')).toContain('@@id([space, id])')
    expect(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts).toEqual({ start: 'node dist/main.js', build: 'nest build' })
    const log = s.log.join('\n')
    expect(log).toContain(`Created database ${new URL(newUrl).pathname.slice(1)}`)
    expect(log).toContain('findFirst')
    expect(log).toContain('Fields not moved to anoDB (relations etc.): User.todos, Todo.owner')

    // the copied rows are anoDB's: committed (createdAt, createdBy) and readable with the keys init wrote
    const check = new pg.Pool({ connectionString: newUrl })
    onCleanup(() => check.end())
    const { rows } = await check.query(`SELECT id, title, done, priority, due_at, tags, "ownerId", "createdAt", "createdBy" FROM todos ORDER BY title`)
    expect(rows.map((r) => [r.title, r.done, r.priority, r.due_at, r.tags, r.ownerId])).toEqual([
      ['eggs', true, 'LOW', null, [], null],
      ['milk', false, 'HIGH', '2026-12-01T09:00:00.000Z', ['shop', 'food'], users[0].id],
    ])
    // committed by anoDB; rows that keep a foreign id (not <pubkey>-…) have no owner, so no createdBy
    expect(rows.every((r) => Number(r.createdAt) > 0 && r.createdBy === null)).toBe(true)
    expect(rows.every((r) => /^[0-9a-f-]{36}$/.test(r.id))).toBe(true) // the old uuids are kept as ids
    expect((await check.query('SELECT count(*)::int AS n FROM anodb_ext')).rows[0].n).toBe(0)
    const db = await createAnoDB({
      appId: env.ANODB_APP_ID!,
      schema: defineSchema(anodbTables(parsePrismaSchema(PRISMA_SCHEMA).models)),
      driver: pgDriver(await pgPool(newUrl), { close: false }),
      keyStore: envKeyStore(env),
      relays: [],
    })
    onCleanup(() => db.close())
    expect((await db.selectFrom('users').select('name').execute()).map((r) => r.name)).toEqual(['sho'])
  })
})
