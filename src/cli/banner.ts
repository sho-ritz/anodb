import { readFileSync } from 'node:fs'

// "anoDB" in the ANSI Shadow figlet style, with a lowercase "ano" (3-row body) next to an
// uppercase "DB" (5-row body). The last row is the shadow.
const GLYPHS: Record<string, string[]> = {
  a: [
    '        ',
    '        ',
    ' █████╗ ',
    '██╔══██║',
    '╚██████║',
    ' ╚═════╝',
  ],
  n: [
    '        ',
    '        ',
    '██████╗ ',
    '██╔══██╗',
    '██║  ██║',
    '╚═╝  ╚═╝',
  ],
  o: [
    '         ',
    '         ',
    ' ██████╗ ',
    '██╔═══██╗',
    '╚██████╔╝',
    ' ╚═════╝ ',
  ],
  D: [
    '██████╗ ',
    '██╔══██╗',
    '██║  ██║',
    '██║  ██║',
    '██████╔╝',
    '╚═════╝ ',
  ],
  B: [
    '██████╗ ',
    '██╔══██╗',
    '██████╔╝',
    '██╔══██╗',
    '██████╔╝',
    '╚═════╝ ',
  ],
}

const WORD = 'anoDB'
const GAP = ' '

/** The uncoloured art: one string per row, all the same width. */
export function artRows(): string[] {
  const len = (s: string) => [...s].length
  const pad = (s: string, w: number) => s + ' '.repeat(w - len(s))
  // Each glyph as a block exactly as wide as its widest row, then one space between glyphs.
  const letters = [...WORD].map((c) => {
    const rows = GLYPHS[c]!.map((r) => r.trimEnd())
    const w = Math.max(...rows.map(len))
    return rows.map((r) => pad(r, w))
  })
  const rows = letters[0]!.map((_, r) => letters.map((g) => g[r]).join(GAP))
  return rows.map((r) => pad(r.trimEnd(), Math.max(...rows.map((x) => len(x.trimEnd())))))
}

export type ColorLevel = 0 | 1 | 2 | 3 // none, 16 colours, 256 colours, truecolor

/** Colour support of the terminal, following the NO_COLOR / FORCE_COLOR conventions. */
export function colorLevel(env: NodeJS.ProcessEnv, isTTY: boolean): ColorLevel {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 0
  const force = env.FORCE_COLOR
  if (force !== undefined) {
    if (force === '0' || force === 'false') return 0
    if (force === '1' || force === 'true' || force === '') return Math.max(1, detect(env)) as ColorLevel
    const n = Number(force)
    if (n >= 1 && n <= 3) return n as ColorLevel
  }
  if (!isTTY || env.TERM === 'dumb') return 0
  return Math.max(1, detect(env)) as ColorLevel
}

function detect(env: NodeJS.ProcessEnv): ColorLevel {
  const ct = (env.COLORTERM ?? '').toLowerCase()
  if (ct === 'truecolor' || ct === '24bit') return 3
  if (env.WT_SESSION || env.TERM_PROGRAM === 'iTerm.app' || env.TERM_PROGRAM === 'vscode') return 3
  if (/256/.test(env.TERM ?? '')) return 2
  return env.TERM ? 1 : 0
}

/** HSL (h in degrees, s / l in 0..1) to RGB 0..255. */
type RGB = [number, number, number]

// The logo's type gradient (assets/anodb-logo.svg): cyan → lavender → purple.
const STOPS: RGB[] = [
  [0x73, 0xf8, 0xe9],
  [0xad, 0xad, 0xff],
  [0xd2, 0x9a, 0xff],
]

/** The colour at `t` (0..1) along STOPS, interpolated in RGB. */
function gradientAt(t: number): RGB {
  const x = t * (STOPS.length - 1)
  const i = Math.min(Math.floor(x), STOPS.length - 2)
  const f = x - i
  const [a, b] = [STOPS[i]!, STOPS[i + 1]!]
  return [0, 1, 2].map((k) => Math.round(a[k]! + (b[k]! - a[k]!) * f)) as RGB
}

function to256([r, g, b]: RGB): number {
  const c = (v: number) => Math.round((v / 255) * 5)
  return 16 + 36 * c(r) + 6 * c(g) + c(b)
}

const BASIC = [96, 36, 94, 35, 95] // bright cyan, cyan, bright blue, magenta, bright magenta

const SLANT = 1.5 // columns the colour bands shift per row

/**
 * Paints `text` with the left-to-right cyan → purple gradient. `row` of `rows` slants the bands;
 * the range covers `width` plus the slant, so no row runs past the last colour.
 */
function gradient(text: string, level: ColorLevel, row = 0, width = [...text].length, rows = 1): string {
  if (level === 0) return text
  const span = Math.max(width - 1 + (rows - 1) * SLANT, 1)
  let out = ''
  let col = 0
  for (const ch of text) {
    if (ch === ' ') {
      out += ch
    } else {
      const t = Math.min(Math.max((col + row * SLANT) / span, 0), 1)
      const rgb = gradientAt(t)
      const code =
        level === 3 ? `38;2;${rgb.join(';')}` : level === 2 ? `38;5;${to256(rgb)}` : `${BASIC[Math.min(Math.floor(t * BASIC.length), BASIC.length - 1)]}`
      out += `\x1b[${code}m${ch}`
    }
    col++
  }
  return `${out}\x1b[39m`
}

export function cliVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }
    return pkg.version ?? ''
  } catch {
    return ''
  }
}

/**
 * The cyan → purple anoDB banner, sized for a terminal of `columns`: the big art when it fits,
 * else a one-line logo. Ends with a newline.
 */
export function banner(opts: { level: ColorLevel; columns?: number; version?: string }): string {
  const { level, version } = opts
  const dim = (s: string) => (level ? `\x1b[2m${s}\x1b[22m` : s)
  const tagline = `Absolutely No DB${version ? `  v${version}` : ''}`
  const rows = artRows()
  const artWidth = [...rows[0]!].length
  const columns = opts.columns || 80
  if (columns < artWidth + 2) return `\n  ${gradient('anoDB', level)}  ${dim(tagline)}\n`
  const art = rows.map((r, i) => `  ${gradient(r, level, i, artWidth, rows.length)}`).join('\n')
  return `\n${art}\n  ${dim(tagline)}\n`
}
