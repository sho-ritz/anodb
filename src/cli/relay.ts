import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ANODB_KINDS } from '../relay/core.js'
import { type Lang, detectLang } from './i18n.js'

/**
 * `anodb relay deploy` — host your own anoDB relay on your Cloudflare account (Workers + a
 * SQLite-backed Durable Object), in one command. The first run opens Wrangler's browser login;
 * the Worker name is kept in `.anodb/relay/relay.json`, so later runs update the same Worker
 * and keep its stored events.
 *
 * `--blobs` adds a Blossom server for encrypted files on an R2 bucket to the same Worker
 * (`relay/blossom.ts`). Files are read at the Worker's origin; uploads go to a secret path kept in
 * relay.json.
 */

/** Pinned so every deploy uses the same tool (bump deliberately). */
export const WRANGLER = 'wrangler@4.161.0'
const COMPATIBILITY_DATE = '2026-10-01'

export interface RelayFlags {
  lang?: Lang
  name?: string
  /** `anodb` (default), `*` (every kind) or a comma-separated list. */
  kinds?: string
  dir?: string
  dryRun?: boolean
  port?: number
  /** Blossom on R2: `true` adds it, `false` removes the binding (the bucket is kept). Remembered. */
  blobs?: boolean
}

export interface RelayState {
  name: string
  url?: string
  /** Blossom on R2 (`--blobs`). */
  blobs?: { bucket: string; uploadPath: string }
  /** Upload URL for `blobServers` (origin + uploadPath). */
  blobUrl?: string
  deployedAt?: string
}

/** Runs a command. `capture` returns stdout (still echoed); otherwise output goes to the terminal. */
export type Runner = (cmd: string, args: string[], opts: { cwd: string; capture?: boolean; env?: Record<string, string> }) => Promise<{ code: number; stdout: string }>

const t = {
  ja: {
    login: 'Cloudflare にログインします（ブラウザが開きます）…',
    deploying: (n: string) => `リレー「${n}」を Cloudflare にデプロイしています…`,
    dryRun: (d: string) => `ビルドのみ行いました（デプロイなし）: ${d}`,
    done: (u: string) => `✔ リレーを公開しました: ${u}`,
    use: (u: string) => `アプリで使う: createAnoDB({ …, relays: ['${u}'] })  または  npx @anodb/cli init --relays ${u}`,
    again: '再実行すると同じ Worker と保存済みのイベントを使って更新します。',
    noUrl: 'デプロイは完了しましたが URL を読み取れませんでした。Cloudflare のダッシュボードで workers.dev の URL を確認してください。',
    failed: (c: number) => `wrangler が失敗しました（終了コード ${c}）`,
    dev: (p: number) => `ローカルでリレーを起動します: ws://localhost:${p}`,
    devBlobs: (u: string) => `ファイル置き場（Blossom、ローカルの R2）: ${u}`,
    bucket: (b: string) => `R2 バケット「${b}」を作成しています…`,
    bucketFailed: (b: string) =>
      `R2 バケット「${b}」を作成できませんでした。R2 を使うには、Cloudflare のダッシュボードで R2 を有効にする必要があります（支払い方法の登録が求められます。無料枠: 10 GB）。有効にしてから再実行してください。`,
    blobsDone: (u: string) => `✔ ファイル置き場（Blossom on R2）も公開しました: ${u}`,
    blobsUse: (u: string) => `アプリで使う: createAnoDB({ …, blobServers: ['${u}'] })`,
    blobsNote: 'この URL はアップロード用です。アプリに組み込むと、アプリのコードを読んだ人には分かります（無関係な第三者のアップロードを防ぐためのものです）。',
    blobsOff: (b: string) => `ファイル置き場を外しました（R2 バケット「${b}」とその中のファイルは残っています）。`,
  },
  en: {
    login: 'Logging in to Cloudflare (a browser window opens)…',
    deploying: (n: string) => `Deploying relay "${n}" to Cloudflare…`,
    dryRun: (d: string) => `Built without deploying: ${d}`,
    done: (u: string) => `✔ Your relay is live: ${u}`,
    use: (u: string) => `Use it: createAnoDB({ …, relays: ['${u}'] })  or  npx @anodb/cli init --relays ${u}`,
    again: 'Run it again to update the same Worker; stored events are kept.',
    noUrl: 'Deployed, but the URL could not be read. Find the workers.dev URL in the Cloudflare dashboard.',
    failed: (c: number) => `wrangler failed (exit code ${c})`,
    dev: (p: number) => `Starting the relay locally: ws://localhost:${p}`,
    devBlobs: (u: string) => `File storage (Blossom, local R2): ${u}`,
    bucket: (b: string) => `Creating the R2 bucket "${b}"…`,
    bucketFailed: (b: string) =>
      `Could not create the R2 bucket "${b}". R2 has to be enabled in the Cloudflare dashboard first (it asks for a payment method; free tier: 10 GB). Enable it and run this again.`,
    blobsDone: (u: string) => `✔ File storage (Blossom on R2) is live too: ${u}`,
    blobsUse: (u: string) => `Use it: createAnoDB({ …, blobServers: ['${u}'] })`,
    blobsNote: 'This is the upload URL. Once it is in your app, anyone who reads the app\'s code can find it (it keeps out unrelated uploads).',
    blobsOff: (b: string) => `File storage removed (the R2 bucket "${b}" and its files are kept).`,
  },
}

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export const defaultRunner: Runner = (cmd, args, { cwd, capture, env }) =>
  new Promise((done, fail) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit',
      shell: process.platform === 'win32',
    })
    let stdout = ''
    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString()
      process.stdout.write(d)
    })
    child.on('error', fail)
    child.on('close', (code) => done({ code: code ?? 1, stdout }))
  })

/** The compiled Worker shipped in this package. */
export function workerEntry(): string {
  return fileURLToPath(new URL('../relay/worker.js', import.meta.url))
}

export function kindsVar(kinds: string | undefined): string {
  const k = (kinds ?? 'anodb').trim()
  if (k === 'anodb') return ANODB_KINDS.join(',')
  if (k === '*') return '*'
  const list = k.split(',').map((s) => s.trim())
  if (list.length === 0 || !list.every((s) => /^\d{1,5}$/.test(s))) throw new Error('--kinds must be anodb, * or a comma-separated list of kinds')
  return list.join(',')
}

/** Bucket name for a Worker's files (R2: 3–63 lowercase letters, digits and -). */
export const blobBucketName = (worker: string): string => `${worker.slice(0, 57)}-blobs`

/** A new secret upload path. */
export const newUploadPath = (): string => `/u/${randomBytes(16).toString('hex')}`

/** wrangler.toml for the relay. `main` is relative so the folder can be committed. */
export function wranglerToml(name: string, dir: string, entry: string, kinds: string, blobs?: { bucket: string; uploadPath: string }): string {
  const main = relative(dir, entry).split(sep).join('/')
  const blobVars = blobs ? `BLOSSOM_UPLOAD_PATH = "${blobs.uploadPath}"\n` : ''
  const blobBinding = blobs
    ? `
# Blossom (encrypted files): read at the Worker's origin, uploaded under BLOSSOM_UPLOAD_PATH.
[[r2_buckets]]
binding = "BLOBS"
bucket_name = "${blobs.bucket}"
`
    : ''
  return `# Generated by \`anodb relay deploy\`. Re-running the command rewrites this file.
name = "${name}"
main = "${main}"
compatibility_date = "${COMPATIBILITY_DATE}"
workers_dev = true

[vars]
RELAY_KINDS = "${kinds}"
${blobVars}
[[durable_objects.bindings]]
name = "RELAY"
class_name = "Relay"

# SQLite-backed Durable Object: events live in its SQL storage and survive redeploys.
[[migrations]]
tag = "v1"
new_sqlite_classes = ["Relay"]
${blobBinding}`
}

/** The relay URL from wrangler's deploy output (https://<name>.<account>.workers.dev → wss://…). */
export function relayUrlFrom(output: string): string | null {
  const m = /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev\b/i.exec(output)
  return m ? m[0].replace(/^https:/, 'wss:') : null
}

/** Blossom upload URL for a relay URL: wss://host → https://host/u/<token>. */
export const blobUrlFor = (relayUrl: string, uploadPath: string): string => `${relayUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:')}${uploadPath}`

function prepare(flags: RelayFlags, cwd: string) {
  const dir = resolve(cwd, flags.dir ?? '.anodb/relay')
  mkdirSync(dir, { recursive: true })
  const stateFile = join(dir, 'relay.json')
  const prev: RelayState | null = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as RelayState) : null
  const name = flags.name ?? prev?.name ?? 'anodb-relay'
  if (!NAME.test(name)) throw new Error(`invalid Worker name "${name}" (lowercase letters, digits and -)`)
  // Blossom stays on once added; the upload path is kept so existing app configs keep working.
  const wantBlobs = flags.blobs ?? Boolean(prev?.blobs)
  const blobs = wantBlobs ? { bucket: prev?.blobs?.bucket ?? blobBucketName(name), uploadPath: prev?.blobs?.uploadPath ?? newUploadPath() } : undefined
  const config = join(dir, 'wrangler.toml')
  writeFileSync(config, wranglerToml(name, dir, workerEntry(), kindsVar(flags.kinds), blobs))
  // wrangler keeps local dev state and build output next to the config.
  const ignore = join(dir, '.gitignore')
  if (!existsSync(ignore)) writeFileSync(ignore, '.wrangler/\ndist/\n')
  return { dir, stateFile, prev, name, config, blobs }
}

export async function runRelay(
  sub: string | undefined,
  flags: RelayFlags,
  { cwd, run = defaultRunner, log = console.log }: { cwd: string; run?: Runner; log?: (s: string) => void },
): Promise<RelayState | null> {
  const m = t[flags.lang ?? detectLang()]
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const wrangler = (args: string[], capture = false) => run(npx, ['--yes', WRANGLER, ...args], { cwd, capture })

  if (sub === 'dev') {
    const { config, blobs } = prepare(flags, cwd)
    const port = flags.port ?? 8787
    log(m.dev(port))
    if (blobs) log(m.devBlobs(`http://localhost:${port}${blobs.uploadPath}`))
    const r = await wrangler(['dev', '--config', config, '--port', String(port)])
    if (r.code !== 0) throw new Error(m.failed(r.code))
    return null
  }
  if (sub !== 'deploy') throw new Error('usage: anodb relay deploy | anodb relay dev')

  const { dir, stateFile, prev, name, config, blobs } = prepare(flags, cwd)
  if (flags.dryRun) {
    const out = join(dir, 'dist')
    const r = await wrangler(['deploy', '--config', config, '--dry-run', '--outdir', out])
    if (r.code !== 0) throw new Error(m.failed(r.code))
    log(m.dryRun(out))
    return { name }
  }
  // CI can use CLOUDFLARE_API_TOKEN; otherwise make sure there is a login (browser OAuth).
  if (!process.env.CLOUDFLARE_API_TOKEN) {
    const who = await wrangler(['whoami'], true)
    if (who.code !== 0 || /not authenticated|wrangler login/i.test(who.stdout)) {
      log(m.login)
      const l = await wrangler(['login'])
      if (l.code !== 0) throw new Error(m.failed(l.code))
    }
  }
  if (blobs) {
    // `r2 bucket create` fails when the bucket exists, so look first.
    const list = await wrangler(['r2', 'bucket', 'list'], true)
    if (list.code !== 0 || !new RegExp(`(^|\\s)${blobs.bucket}(\\s|$)`, 'm').test(list.stdout)) {
      log(m.bucket(blobs.bucket))
      const c = await wrangler(['r2', 'bucket', 'create', blobs.bucket], true)
      if (c.code !== 0) throw new Error(m.bucketFailed(blobs.bucket))
    }
  }
  log(m.deploying(name))
  const r = await wrangler(['deploy', '--config', config], true)
  if (r.code !== 0) throw new Error(m.failed(r.code))
  const url = relayUrlFrom(r.stdout) ?? prev?.url
  const blobUrl = blobs && url ? blobUrlFor(url, blobs.uploadPath) : undefined
  const state: RelayState = { name, ...(url ? { url } : {}), ...(blobs ? { blobs } : {}), ...(blobUrl ? { blobUrl } : {}), deployedAt: new Date().toISOString() }
  mkdirSync(dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`)
  if (url) {
    log(m.done(url))
    log(m.use(url))
  } else log(m.noUrl)
  if (blobUrl) {
    log(m.blobsDone(blobUrl))
    log(m.blobsUse(blobUrl))
    log(m.blobsNote)
  }
  if (!blobs && prev?.blobs) log(m.blobsOff(prev.blobs.bucket))
  log(m.again)
  return state
}
