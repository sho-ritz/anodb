import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RESERVED_COLUMNS } from '../schema.js'
import type { ColumnType } from '../types.js'

/**
 * Moving a Prisma project onto anoDB (PostgreSQL server). anoDB creates and owns the tables, so
 * the Prisma models are rewritten to the shape anoDB gives them, and Prisma keeps working as the
 * query layer: its writes to those tables are synced by anoDB like its own.
 */

export interface PrismaField {
  /** Prisma field name. */
  name: string
  /** Column name in the database (`@map`, else the field name). */
  column: string
  type: string
  list: boolean
  /** Set when the field is the model's single `@id`. */
  id: boolean
  /** anoDB column type; null when the field is not stored (relations, reserved names, Bytes). */
  anodb: ColumnType | null
}

export interface PrismaModel {
  name: string
  /** Table name (`@@map`, else the model name). */
  table: string
  fields: PrismaField[]
  /** Already in the shape `rewritePrismaSchema` produces. */
  adopted: boolean
}

export interface PrismaSchema {
  /** Path relative to the project. */
  path: string
  source: string
  models: PrismaModel[]
}

const SCALAR: Record<string, ColumnType | null> = {
  String: 'text',
  Int: 'integer',
  BigInt: 'integer',
  Float: 'real',
  Decimal: 'real',
  Boolean: 'boolean',
  Json: 'json',
  DateTime: 'text',
  Bytes: null,
}

const PRISMA_TYPE: Record<ColumnType, string> = { text: 'String', integer: 'BigInt', real: 'Float', boolean: 'Boolean', json: 'Json' }

/** The schema file: `schema` in prisma.config.ts or package.json, else `prisma/schema.prisma`. */
export function findPrismaSchema(cwd: string): string | null {
  const candidates: string[] = []
  for (const f of ['prisma.config.ts', 'prisma.config.mts', 'prisma.config.js', 'prisma.config.mjs']) {
    if (!existsSync(join(cwd, f))) continue
    const m = /\bschema\s*:\s*['"]([^'"]+)['"]/.exec(readFileSync(join(cwd, f), 'utf8'))
    if (m) candidates.push(m[1]!)
  }
  try {
    const s = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).prisma?.schema
    if (typeof s === 'string') candidates.push(s)
  } catch {}
  candidates.push('prisma/schema.prisma', 'schema.prisma')
  return candidates.find((c) => c.endsWith('.prisma') && existsSync(join(cwd, c))) ?? null
}

const blocks = (src: string, kind: string) => [...src.matchAll(new RegExp(`^${kind}\\s+(\\w+)\\s*\\{([\\s\\S]*?)^\\}`, 'gm'))]
const mapped = (attrs: string, at: '@map' | '@@map') => new RegExp(`${at}\\(\\s*(?:name\\s*:\\s*)?"([^"]+)"`).exec(attrs)?.[1]

export function parsePrismaSchema(source: string, path = 'prisma/schema.prisma'): PrismaSchema {
  const enums = new Set(blocks(source, 'enum').map((b) => b[1]!))
  const models: PrismaModel[] = []
  for (const [, name, body] of blocks(source, 'model')) {
    const lines = body!.split('\n').map((l) => l.replace(/\/\/.*$/, '').trim())
    const table = lines.map((l) => (l.startsWith('@@map') ? mapped(l, '@@map') : undefined)).find(Boolean) ?? name!
    const fields: PrismaField[] = []
    for (const l of lines) {
      const m = /^(\w+)\s+(\w+(?:\([^)]*\))?)(\[\])?(\?)?\s*(.*)$/.exec(l)
      if (!m || l.startsWith('@@')) continue
      const [, fname, type, list, , attrs] = m
      const column = mapped(attrs!, '@map') ?? fname!
      const scalar = enums.has(type!) ? 'text' : type! in SCALAR ? SCALAR[type!]! : undefined
      const reserved = RESERVED_COLUMNS.has(fname!) || RESERVED_COLUMNS.has(column)
      const anodb = scalar === undefined || scalar === null || reserved ? null : list ? 'json' : scalar
      fields.push({ name: fname!, column, type: type!, list: Boolean(list), id: /@id\b/.test(attrs!), anodb })
    }
    const adopted = /@@id\(\s*\[\s*space\s*,\s*id\s*\]\s*\)/.test(body!)
    models.push({ name: name!, table, fields, adopted })
  }
  return { path, source, models }
}

/** anoDB schema (`defineSchema` argument) for the models. */
export function anodbTables(models: PrismaModel[]): Record<string, Record<string, ColumnType>> {
  const tables: Record<string, Record<string, ColumnType>> = {}
  for (const m of models) {
    if (m.adopted) {
      // already rewritten (init ran before): the stored columns are everything but anoDB's own
      const back = Object.fromEntries(Object.entries(PRISMA_TYPE).map(([k, v]) => [v, k as ColumnType]))
      tables[m.table] = Object.fromEntries(m.fields.filter((f) => !RESERVED_COLUMNS.has(f.column) && back[f.type]).map((f) => [f.column, back[f.type]!]))
      continue
    }
    tables[m.table] = Object.fromEntries(m.fields.filter((f) => f.anodb).map((f) => [f.column, f.anodb!]))
  }
  return tables
}

/** Fields that cannot be kept as they are (for the report). */
export function droppedFields(models: PrismaModel[]): string[] {
  const out: string[] = []
  for (const m of models) {
    if (m.adopted) continue
    for (const f of m.fields) {
      if (f.anodb) continue
      const reserved = RESERVED_COLUMNS.has(f.name) || RESERVED_COLUMNS.has(f.column)
      if (!reserved) out.push(`${m.name}.${f.name}`)
    }
  }
  return out
}

function modelBlock(m: PrismaModel, ds: string): string {
  const rows: Array<[string, string]> = [
    ['space', 'String   @default(dbgenerated())'],
    ['id', 'String   @default(dbgenerated())'],
  ]
  for (const f of m.fields) {
    if (!f.anodb) continue
    const t = `${PRISMA_TYPE[f.anodb]}?`
    rows.push([f.name, f.column === f.name ? t : `${t.padEnd(8)} @map("${f.column}")`])
  }
  // timestamptz on Postgres (anoDB sets them; Prisma reads Date).
  rows.push(['createdAt', `DateTime? @${ds}.Timestamptz`], ['updatedAt', `DateTime  @default(dbgenerated()) @${ds}.Timestamptz`], ['createdBy', 'String?'], ['updatedBy', 'String?'])
  const w = Math.max(...rows.map(([n]) => n.length))
  return `model ${m.name} {
${rows.map(([n, t]) => `  ${n.padEnd(w)} ${t}`.trimEnd()).join('\n')}

  @@id([space, id])
  @@map("${m.table}")
}`
}

/**
 * The models in anoDB's table shape: `(space, id)` primary key, the stored fields as nullable
 * columns, and anoDB's own columns (times are `timestamptz`). Relation fields are removed:
 * anoDB tables have no foreign keys; the scalar key fields stay as ordinary columns.
 */
export function rewritePrismaSchema(schema: PrismaSchema): string {
  let out = schema.source
  // Native types are written with the datasource's name (`@db.Timestamptz`).
  const ds = /^\s*datasource\s+(\w+)\s*\{/m.exec(schema.source)?.[1] ?? 'db'
  for (const [whole, name] of blocks(schema.source, 'model')) {
    const m = schema.models.find((x) => x.name === name)
    if (!m || m.adopted) continue
    out = out.replace(whole, `// Table created and kept in sync by anoDB (src/anodb/schema). Do not run prisma migrate on it.\n${modelBlock(m, ds)}`)
  }
  return out
}

/** Scripts without `prisma migrate` (it would try to create, or reset, anoDB's tables). */
export function withoutPrismaMigrate(scripts: Record<string, string>): { scripts: Record<string, string>; changed: string[] } {
  const out: Record<string, string> = {}
  const changed: string[] = []
  for (const [k, v] of Object.entries(scripts)) {
    if (/^\s*prisma\s+migrate\b[^&|;]*$/.test(v)) {
      changed.push(k)
      continue
    }
    const nv = v.replace(/\bprisma\s+migrate\s+(deploy|dev)\b[^&|;]*?\s*&&\s*/g, '').replace(/\s*&&\s*prisma\s+migrate\s+(deploy|dev)\b[^&|;]*/g, '')
    if (nv !== v) changed.push(k)
    out[k] = nv
  }
  return { scripts: out, changed }
}

/** The same server with another database: `postgres://…/app` → `postgres://…/app_anodb`. */
export function siblingDatabaseUrl(url: string, suffix = '_anodb'): string {
  try {
    const u = new URL(url)
    const name = decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres'
    u.pathname = `/${encodeURIComponent(name + suffix)}`
    return u.toString()
  } catch {
    return url
  }
}

/** Database name and a URL for the server's maintenance database. */
export function splitDatabaseUrl(url: string): { name: string; admin: string } {
  const u = new URL(url)
  const name = decodeURIComponent(u.pathname.replace(/^\//, ''))
  u.pathname = '/postgres'
  return { name, admin: u.toString() }
}
