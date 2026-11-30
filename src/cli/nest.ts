import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type NetOptions, netLines } from './net.js'

/** NestJS: anoDB as a global module (`ANODB` provider), opened at startup and closed on shutdown. */

export type NodeDriver = 'sqlite' | 'pglite' | 'postgres'

export function nestModuleTemplate(driver: NodeDriver, appId: string, relays: string[] | NetOptions | null, ext: string): string {
  const imports =
    driver === 'postgres'
      ? `import { createAnoDB, pgDriver } from '@anodb/core'\nimport pg from 'pg'`
      : driver === 'pglite'
        ? `import { PGlite } from '@electric-sql/pglite'\nimport { createAnoDB, pgliteDriver } from '@anodb/core'`
        : `import { createAnoDB } from '@anodb/core'\nimport { nodeSqlite } from '@anodb/core/node'`
  const make =
    driver === 'postgres'
      ? 'pgDriver(new pg.Pool({ connectionString: process.env.ANODB_DATABASE_URL }))'
      : driver === 'pglite'
        ? "pgliteDriver(await PGlite.create(process.env.ANODB_PGLITE_DIR ?? 'anodb-pgdata'))"
        : "nodeSqlite(process.env.ANODB_FILE ?? 'anodb.sqlite')"
  const relayLine = netLines(relays, '          ')
  return `import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common'
${imports}
import { schema } from './schema${ext}'

/** Inject with \`@Inject(ANODB) private readonly db: AnoDB\` (Kysely API: db.selectFrom('…')…). */
export const ANODB = Symbol('ANODB')
export type AnoDB = Awaited<ReturnType<typeof createAnoDB<typeof schema>>>

// Keys come from .env (ANODB_DEVICE_KEY / ANODB_DELEGATION), written by \`npx @anodb/cli init\`.${
    driver === 'postgres'
      ? `
// anoDB's tables are ordinary tables in ANODB_DATABASE_URL: writes to them from Prisma, TypeORM or
// psql are synced too, as long as this module is running.`
      : ''
  }
@Global()
@Module({
  providers: [
    {
      provide: ANODB,
      useFactory: async () =>
        createAnoDB({
          appId: process.env.ANODB_APP_ID ?? ${JSON.stringify(appId)},
          schema,
          driver: ${make},${relayLine}
        }),
    },
  ],
  exports: [ANODB],
})
export class AnodbModule implements OnApplicationShutdown {
  constructor(@Inject(ANODB) private readonly db: AnoDB) {}

  async onApplicationShutdown(): Promise<void> {
    await this.db.close()
  }
}
`
}

/** The root module: `src/app.module.ts` (or .js). */
export function findAppModule(cwd: string): string | null {
  return ['src/app.module.ts', 'src/app.module.js', 'src/app.module.mts'].find((f) => existsSync(join(cwd, f))) ?? null
}

/**
 * Add `AnodbModule` to the root module's `imports`. Only edits when `@Module({` occurs once.
 * Returns false when it is already there or the file has an unexpected shape.
 */
export function wireNestModule(cwd: string, appModule: string, importFrom: string): boolean {
  const path = join(cwd, appModule)
  const src = readFileSync(path, 'utf8')
  if (src.includes('AnodbModule')) return false
  if ((src.match(/@Module\(\s*\{/g) ?? []).length !== 1) return false
  let out: string
  if ((src.match(/\bimports\s*:\s*\[/g) ?? []).length === 1) out = src.replace(/\bimports\s*:\s*\[(\s*)/, (_, ws: string) => `imports: [${ws}AnodbModule,${ws.includes('\n') ? ws : ' '}`)
  else if (!/\bimports\s*:/.test(src)) out = src.replace(/@Module\(\s*\{/, (s) => `${s}\n  imports: [AnodbModule],`)
  else return false
  const lines = out.split('\n')
  let last = -1
  lines.forEach((l, i) => {
    if (/^import\s/.test(l)) last = i
  })
  while (last >= 0 && last < lines.length - 1 && !/['"];?\s*$/.test(lines[last]!)) last++
  lines.splice(last + 1, 0, `import { AnodbModule } from '${importFrom}'`)
  writeFileSync(path, lines.join('\n'))
  return true
}
