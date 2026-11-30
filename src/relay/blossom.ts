import { verifyEvent } from 'nostr-tools/pure'
import type { NostrEvent } from '../types.js'

/**
 * A Blossom server (BUD-01/02/11) on an R2 bucket, served by the relay Worker
 * (`npx anodb relay deploy --blobs`). Blobs are content-addressed: the key is the sha256 of the
 * bytes, and R2 checks that sha256 while the upload streams in, so nothing is buffered in the
 * Worker.
 *
 * Reading is public (`GET /<sha256>`): anoDB stores only ciphertext there. Uploading and deleting
 * live under a secret path (`/u/<token>/upload`, `/u/<token>/<sha256>`), so the bucket is not an
 * open file host for anyone who finds the Worker. The upload URL is part of your app's config, so
 * it keeps out drive-by uploads, not someone who reads your app's code.
 *
 * Minimal local types keep this file free of a dependency on @cloudflare/workers-types.
 */

export interface R2ObjectLike {
  size: number
  uploaded: Date
  customMetadata?: Record<string, string>
}
export interface R2ObjectBodyLike extends R2ObjectLike {
  body: ReadableStream
}
/** The part of an R2 bucket binding the Blossom server uses. */
export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>
  get(key: string): Promise<R2ObjectBodyLike | null>
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | Uint8Array,
    options?: { sha256?: string; customMetadata?: Record<string, string>; httpMetadata?: { contentType?: string } },
  ): Promise<R2ObjectLike | null>
  delete(key: string): Promise<void>
}

export interface BlossomOptions {
  /** Path prefix for uploads and deletes, e.g. `/u/<token>`. `''` allows them at the root. */
  uploadPath: string
  /** Largest accepted upload in bytes. */
  maxBytes: number
}

/** Default upload limit: Cloudflare's Free and Pro plans reject request bodies over 100 MB. */
export const DEFAULT_MAX_BLOB_BYTES = 100 * 1024 * 1024

const AUTH_KIND = 24242
const HASH = /^\/([0-9a-f]{64})(?:\.[A-Za-z0-9]{1,10})?$/

export const BLOSSOM_CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  // `*` does not cover Authorization, so it is listed.
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-SHA-256, *',
  'Access-Control-Allow-Methods': 'GET, HEAD, PUT, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'X-Reason',
  'Access-Control-Max-Age': '86400',
}

const reply = (status: number, reason?: string, headers: Record<string, string> = {}) =>
  new Response(status === 204 || !reason ? null : `${reason}\n`, {
    status,
    headers: { ...BLOSSOM_CORS, ...(reason ? { 'X-Reason': reason, 'Content-Type': 'text/plain; charset=utf-8' } : {}), ...headers },
  })

function decodeToken(token: string): unknown {
  // BUD-11 uses base64url without padding; older clients send standard base64.
  const b64 = token.replaceAll('-', '+').replaceAll('_', '/')
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))))
}

/** The uploader's pubkey from a BUD-11 `Authorization: Nostr …` header, or the reason it fails. */
export function checkAuth(request: Request, action: 'upload' | 'delete', hash: string, now = Math.floor(Date.now() / 1000)): { pubkey: string } | { reason: string } {
  const h = request.headers.get('Authorization') ?? ''
  if (!h.startsWith('Nostr ')) return { reason: 'missing Nostr authorization' }
  let ev: NostrEvent
  try {
    ev = decodeToken(h.slice(6).trim()) as NostrEvent
  } catch {
    return { reason: 'unreadable authorization' }
  }
  if (typeof ev !== 'object' || ev === null || !Array.isArray(ev.tags)) return { reason: 'unreadable authorization' }
  const tag = (n: string) => ev.tags.filter((t) => t[0] === n).map((t) => t[1])
  if (ev.kind !== AUTH_KIND) return { reason: 'authorization must be kind 24242' }
  if (!(ev.created_at <= now + 60)) return { reason: 'authorization is from the future' }
  if (!(Number(tag('expiration')[0]) > now)) return { reason: 'authorization expired' }
  if (!tag('t').includes(action)) return { reason: `authorization is not for ${action}` }
  if (!tag('x').includes(hash)) return { reason: 'authorization is for another blob' }
  const servers = tag('server')
  if (servers.length > 0 && !servers.includes(new URL(request.url).hostname.toLowerCase())) return { reason: 'authorization is for another server' }
  if (!verifyEvent(ev)) return { reason: 'bad signature' }
  return { pubkey: ev.pubkey }
}

const descriptor = (origin: string, hash: string, size: number, uploaded: Date) => ({
  url: `${origin}/${hash}`,
  sha256: hash,
  size,
  type: 'application/octet-stream',
  uploaded: Math.floor(uploaded.getTime() / 1000),
})

/**
 * Serves the Blossom routes, or returns `null` for other requests (the relay handles them).
 */
export async function handleBlossom(request: Request, bucket: R2BucketLike, opts: BlossomOptions): Promise<Response | null> {
  const url = new URL(request.url)
  const prefix = opts.uploadPath.replace(/\/+$/, '')
  const inPrefix = prefix !== '' && (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))
  const write = prefix === '' || inPrefix
  const path = inPrefix ? url.pathname.slice(prefix.length) || '/' : url.pathname
  const method = request.method

  if (path === '/upload') {
    if (!write) return reply(403, 'uploads go to the upload URL of this server')
    if (method !== 'PUT') return reply(405, 'use PUT', { Allow: 'PUT' })
    return upload(request, bucket, opts, url.origin)
  }
  const m = HASH.exec(path)
  if (!m) return inPrefix ? reply(404, 'not found') : null
  const hash = m[1]!
  if (method === 'GET' || method === 'HEAD') {
    const obj = method === 'GET' ? await bucket.get(hash) : await bucket.head(hash)
    if (!obj) return reply(404, 'blob not found')
    const headers = {
      ...BLOSSOM_CORS,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(obj.size),
      // Content-addressed: the bytes behind a hash never change.
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: `"${hash}"`,
    }
    return new Response(method === 'GET' ? (obj as R2ObjectBodyLike).body : null, { headers })
  }
  if (method === 'DELETE') {
    if (!write) return reply(403, 'deletes go to the upload URL of this server')
    const auth = checkAuth(request, 'delete', hash)
    if ('reason' in auth) return reply(401, auth.reason)
    const obj = await bucket.head(hash)
    if (!obj) return reply(404, 'blob not found')
    if (obj.customMetadata?.owner !== auth.pubkey) return reply(403, 'only the uploader can delete this blob')
    await bucket.delete(hash)
    return reply(204)
  }
  return reply(405, 'method not allowed', { Allow: write ? 'GET, HEAD, DELETE' : 'GET, HEAD' })
}

async function upload(request: Request, bucket: R2BucketLike, opts: BlossomOptions, origin: string): Promise<Response> {
  const hash = (request.headers.get('X-SHA-256') ?? '').toLowerCase()
  // The hash must be known up front: R2 verifies it while streaming instead of the Worker buffering the file.
  if (!/^[0-9a-f]{64}$/.test(hash)) return reply(400, 'X-SHA-256 header (sha256 of the body) is required')
  const len = Number(request.headers.get('Content-Length') ?? NaN)
  if (!Number.isSafeInteger(len) || len < 0) return reply(411, 'Content-Length is required')
  if (len > opts.maxBytes) return reply(413, `blob is larger than ${opts.maxBytes} bytes`)
  const auth = checkAuth(request, 'upload', hash)
  if ('reason' in auth) return reply(401, auth.reason)
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...BLOSSOM_CORS, 'Content-Type': 'application/json' } })

  const existing = await bucket.head(hash)
  if (existing) {
    await request.body?.cancel()
    return json(200, descriptor(origin, hash, existing.size, existing.uploaded))
  }
  let stored: R2ObjectLike | null
  try {
    stored = await bucket.put(hash, request.body ?? new Uint8Array(), {
      sha256: hash,
      customMetadata: { owner: auth.pubkey },
      httpMetadata: { contentType: 'application/octet-stream' },
    })
  } catch (e) {
    // R2 rejects the write when the bytes do not hash to X-SHA-256.
    const msg = (e as Error).message ?? ''
    if (/sha|digest|checksum/i.test(msg)) return reply(409, 'body does not match X-SHA-256')
    return reply(500, `storage error: ${msg.slice(0, 200)}`)
  }
  return json(201, descriptor(origin, hash, stored?.size ?? len, stored?.uploaded ?? new Date()))
}
