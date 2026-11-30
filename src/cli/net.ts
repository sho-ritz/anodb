/** Network options written into the generated createAnoDB call. */
export interface NetOptions {
  relays: string[] | null
  /** With `relays`: also use relays picked per space (`autoRelays: true`). */
  autoRelays?: boolean
  blobServers?: string[]
}

/** The option lines (each starting with a newline) for `relays`, `autoRelays` and `blobServers`. */
export function netLines(net: string[] | NetOptions | null, indent: string): string {
  const n: NetOptions = Array.isArray(net) || net === null ? { relays: net } : net
  let s = ''
  if (n.relays && n.autoRelays) {
    s += `\n${indent}// Your own relay (npx anodb relay deploy), plus relays picked per space as a backup.`
    s += `\n${indent}relays: ${JSON.stringify(n.relays)},\n${indent}autoRelays: true,`
  } else if (n.relays) s += `\n${indent}relays: ${JSON.stringify(n.relays)},`
  if (n.blobServers?.length) {
    s += `\n${indent}// Encrypted files (db.blobs) go to your R2 bucket (npx anodb relay deploy --blobs).`
    s += `\n${indent}blobServers: ${JSON.stringify(n.blobServers)},`
  }
  return s
}
