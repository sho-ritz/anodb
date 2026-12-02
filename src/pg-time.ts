import {
  type BinaryOperationNode,
  type KyselyPlugin,
  OperationNodeTransformer,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
  type ValueNode,
} from 'kysely'

/**
 * On Postgres, `createdAt` / `updatedAt` are `timestamptz` columns so that Prisma, Drizzle and psql
 * see dates. anoDB's API still uses epoch milliseconds on every driver: results are converted back
 * (AnoConnection), and this plugin turns numbers compared with those columns into timestamps, so
 * `where('updatedAt', '>', Date.now() - 60_000)` works on SQLite and Postgres alike.
 */

export const TIME_COLUMNS = new Set(['createdAt', 'updatedAt'])

/** epoch ms → ISO timestamp for a `timestamptz` parameter; other values unchanged. */
export const toTimestamp = (v: unknown): unknown => (typeof v === 'number' && Number.isFinite(v) ? new Date(v).toISOString() : v)

type Node = { kind: string; [k: string]: unknown }

function columnName(n: unknown): string | undefined {
  const node = n as Node | undefined
  if (!node) return undefined
  if (node.kind === 'ReferenceNode') return columnName(node.column)
  if (node.kind === 'ColumnNode') return columnName(node.column)
  if (node.kind === 'IdentifierNode') return node.name as string
  return undefined
}

class TimeTransformer extends OperationNodeTransformer {
  protected override transformBinaryOperation(node: BinaryOperationNode): BinaryOperationNode {
    const out = super.transformBinaryOperation(node)
    const left = columnName(out.leftOperand)
    if (!left || !TIME_COLUMNS.has(left)) return out
    const right = out.rightOperand as unknown as Node
    if (right.kind === 'ValueNode') {
      return { ...out, rightOperand: { ...(right as unknown as ValueNode), value: toTimestamp((right as unknown as ValueNode).value) } as ValueNode }
    }
    if (right.kind === 'PrimitiveValueListNode') {
      return { ...out, rightOperand: { ...right, values: Object.freeze((right.values as unknown[]).map(toTimestamp)) } as never }
    }
    if (right.kind === 'ValueListNode') {
      const values = (right.values as Node[]).map((v) => (v.kind === 'ValueNode' ? { ...v, value: toTimestamp(v.value) } : v))
      return { ...out, rightOperand: { ...right, values: Object.freeze(values) } as never }
    }
    return out
  }
}

export class PgTimePlugin implements KyselyPlugin {
  readonly #t = new TimeTransformer()
  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    return this.#t.transformNode(args.node)
  }
  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return args.result
  }
}

/** Rows from Postgres with `timestamptz` values (Date) as epoch ms, like SQLite. */
export function datesToMillis<R>(rows: R[]): R[] {
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue
    const r = row as Record<string, unknown>
    for (const k in r) if (r[k] instanceof Date) r[k] = (r[k] as Date).getTime()
  }
  return rows
}
