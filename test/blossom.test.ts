import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { BlobError, BlobStore } from '../src/blob.js'
import { generateSecretKey } from '../src/crypto.js'
import { type R2BucketLike, type R2ObjectLike, handleBlossom } from '../src/relay/blossom.js'
import worker from '../src/relay/worker.js'

/** In-memory R2 bucket that, like R2, rejects a put whose bytes do not match its sha256 option. */
class MemoryBucket implements R2BucketLike {
  readonly objects = new Map<string, { data: Uint8Array; meta: R2ObjectLike }>()
  async head(key: string) {
    return this.objects.get(key)?.meta ?? null
  }
  async get(key: string) {
    const o = this.objects.get(key)
    return o ? { ...o.meta, body: new Blob([o.data as BlobPart]).stream() } : null
  }
  async put(key: string, value: ReadableStream | ArrayBuffer | Uint8Array, options: { sha256?: string; customMetadata?: Record<string, string> } = {}) {
    const data = value instanceof ReadableStream ? new Uint8Array(await new Response(value).arrayBuffer()) : new Uint8Array(value)
    if (options.sha256 && createHash('sha256').update(data).digest('hex') !== options.sha256) {
      throw new Error('put: The SHA-256 checksum you specified did not match what we received. (BadDigest)')
    }
    const meta: R2ObjectLike = { size: data.length, uploaded: new Date(), customMetadata: options.customMetadata ?? {} }
    this.objects.set(key, { data, meta })
    return meta
  }
  async delete(key: string) {
    this.objects.delete(key)
  }
}

const ORIGIN = 'https://relay.example.workers.dev'
const UPLOAD = '/u/0123456789abcdef'

/** fetch that serves the Blossom routes in-process (Content-Length added like a real client). */
function blossomFetch(bucket: MemoryBucket, maxBytes = 1024 * 1024) {
  const requests: Array<{ method: string; path: string; status: number }> = []
  const f = async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (init?.body instanceof Uint8Array) headers.set('Content-Length', String(init.body.length))
    const req = new Request(input, { ...init, headers })
    const res = (await handleBlossom(req, bucket, { uploadPath: UPLOAD, maxBytes })) ?? new Response('relay', { status: 200 })
    requests.push({ method: req.method, path: new URL(req.url).pathname, status: res.status })
    return res
  }
  return { fetch: f as typeof fetch, requests }
}

describe('Blossom on R2 (relay Worker)', () => {
  it('stores, serves and deletes encrypted files for anoDB clients', async () => {
    const bucket = new MemoryBucket()
    const { fetch, requests } = blossomFetch(bucket)
    const device = generateSecretKey()
    const store = new BlobStore({ deviceSk: device, servers: [`${ORIGIN}${UPLOAD}/`], fetch })

    const ref = await store.put('hello blossom', { type: 'text/plain' })
    expect(ref.servers).toEqual([`${ORIGIN}${UPLOAD}`])
    expect(bucket.objects.get(ref.sha256)?.meta.customMetadata?.owner).toMatch(/^[0-9a-f]{64}$/)
    expect(new TextDecoder().decode((await store.get(ref)).data)).toBe('hello blossom')

    // Reading is public at the origin: older clients keep only the origin of a server URL.
    const res = await fetch(`${ORIGIN}/${ref.sha256}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toContain('immutable')
    expect((await fetch(`${ORIGIN}/${ref.sha256}`, { method: 'HEAD' })).headers.get('Content-Length')).toBe(String(bucket.objects.get(ref.sha256)!.data.length))

    // Another device cannot delete it; the uploader can.
    const other = new BlobStore({ deviceSk: generateSecretKey(), servers: [`${ORIGIN}${UPLOAD}`], fetch })
    expect((await other.delete(ref))[0]).toMatchObject({ ok: false, status: 403 })
    expect((await store.delete(ref))[0]).toMatchObject({ ok: true, status: 204 })
    expect(bucket.objects.size).toBe(0)
    await expect(store.get(ref)).rejects.toThrow(BlobError)
    expect(requests.some((r) => r.method === 'PUT' && r.path === `${UPLOAD}/upload` && r.status === 201)).toBe(true)
  })

  it('refuses uploads outside the upload path, oversized files and bodies that do not match their hash', async () => {
    const bucket = new MemoryBucket()
    const { fetch } = blossomFetch(bucket, 64)
    const device = generateSecretKey()

    // Uploading at the origin (the URL a scanner would try) is refused.
    const atRoot = new BlobStore({ deviceSk: device, servers: [ORIGIN], fetch })
    await expect(atRoot.put('x')).rejects.toThrow(BlobError)
    try {
      await atRoot.put('x')
    } catch (e) {
      expect((e as BlobError).reports[0]).toMatchObject({ status: 403 })
    }

    const store = new BlobStore({ deviceSk: device, servers: [`${ORIGIN}${UPLOAD}`], fetch })
    try {
      await store.put('y'.repeat(200))
      expect.unreachable()
    } catch (e) {
      expect((e as BlobError).reports[0]).toMatchObject({ status: 413 })
    }
    expect(bucket.objects.size).toBe(0)

    // Uploads need an authorization and the hash of the body up front.
    const ref = await store.put('real')
    bucket.objects.clear()
    const put = (body: string, headers: Record<string, string>) => fetch(`${ORIGIN}${UPLOAD}/upload`, { method: 'PUT', body: new TextEncoder().encode(body), headers })
    expect((await put('fake', { 'X-SHA-256': ref.sha256 })).status).toBe(401)
    expect((await put('fake', {})).status).toBe(400)
    expect(bucket.objects.size).toBe(0)
  })

  it('maps an R2 checksum mismatch to 409 and leaves other routes to the relay', async () => {
    const bucket = new MemoryBucket()
    const ok = { uploadPath: UPLOAD, maxBytes: 1024 }
    expect(await handleBlossom(new Request(`${ORIGIN}/`), bucket, ok)).toBeNull()
    expect(await handleBlossom(new Request(`${ORIGIN}/something`), bucket, ok)).toBeNull()
    expect((await handleBlossom(new Request(`${ORIGIN}${UPLOAD}/nope`), bucket, ok))?.status).toBe(404)
    expect((await handleBlossom(new Request(`${ORIGIN}/${'a'.repeat(64)}`), bucket, ok))?.status).toBe(404)
    expect((await handleBlossom(new Request(`${ORIGIN}/${'a'.repeat(64)}`, { method: 'DELETE' }), bucket, ok))?.status).toBe(403)

    // Bytes that do not hash to X-SHA-256, with an authorization for that hash: R2 rejects the put.
    let captured: Request | null = null
    const spy = new BlobStore({
      deviceSk: generateSecretKey(),
      servers: [`${ORIGIN}${UPLOAD}`],
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured = new Request(input, init)
        return new Response(null, { status: 500 })
      }) as typeof fetch,
    })
    await spy.put('original').catch(() => {})
    const req = captured! as Request
    const tampered = new Request(req.url, { method: 'PUT', headers: { ...Object.fromEntries(req.headers), 'Content-Length': '8' }, body: new TextEncoder().encode('tampered') })
    expect((await handleBlossom(tampered, bucket, ok))?.status).toBe(409)
    expect(bucket.objects.size).toBe(0)
  })

  it('the Worker serves Blossom only when a bucket is bound', async () => {
    const bucket = new MemoryBucket()
    const relayHit: string[] = []
    const RELAY = { idFromName: () => 'id', get: () => ({ fetch: async (r: Request) => (relayHit.push(new URL(r.url).pathname), new Response('relay')) }) }
    const hash = 'b'.repeat(64)
    const without = await worker.fetch(new Request(`${ORIGIN}/${hash}`), { RELAY } as never)
    expect(await without.text()).toBe('relay')
    const withBlobs = await worker.fetch(new Request(`${ORIGIN}/${hash}`), { RELAY, BLOBS: bucket, BLOSSOM_UPLOAD_PATH: UPLOAD } as never)
    expect(withBlobs.status).toBe(404)
    const pre = await worker.fetch(new Request(`${ORIGIN}${UPLOAD}/upload`, { method: 'OPTIONS' }), { RELAY, BLOBS: bucket } as never)
    expect(pre.headers.get('Access-Control-Allow-Headers')).toContain('Authorization')
    expect(relayHit).toEqual([`/${hash}`])
  })
})
