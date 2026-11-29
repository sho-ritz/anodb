import { emitKeypressEvents } from 'node:readline'

export interface KeyInput extends NodeJS.ReadableStream {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?(mode: boolean): unknown
}

export interface KeyOutput {
  write(s: string): unknown
  columns?: number
}

interface Key {
  name?: string
  ctrl?: boolean
  sequence?: string
}

const ESC = '\x1b['
const HIDE_CURSOR = `${ESC}?25l`
const SHOW_CURSOR = `${ESC}?25h`
const CLEAR_LINE = `${ESC}2K\r`
const CYAN = (s: string) => `${ESC}36m${s}${ESC}39m`
const DIM = (s: string) => `${ESC}2m${s}${ESC}22m`

/** Terminal columns a character takes: 2 for East Asian wide / fullwidth characters, else 1. */
function charWidth(cp: number): number {
  if (cp < 0x1100) return 1
  return (cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || // CJK … Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK compatibility forms
    (cp >= 0xff00 && cp <= 0xff60) || // fullwidth forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) || // emoji
    (cp >= 0x20000 && cp <= 0x3fffd)
    ? 2
    : 1
}

/** Cuts `s` to at most `max` terminal columns, so every rendered row stays one line. */
export function fitWidth(s: string, max: number): string {
  let total = 0
  for (const ch of s) total += charWidth(ch.codePointAt(0)!)
  if (total <= max) return s
  let w = 0
  let out = ''
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0)!)
    if (w + cw > max - 1) break
    w += cw
    out += ch
  }
  return `${out}…`
}

/**
 * Asks to pick one of `labels` with the arrow keys (also j/k, or a digit to jump), Enter to accept.
 * Returns the chosen index. Ctrl+C restores the terminal and rejects with an `AbortError`.
 * `input` must be a TTY that supports raw mode.
 */
export function selectWithKeys(
  input: KeyInput,
  output: KeyOutput,
  question: string,
  labels: string[],
  defaultIndex: number,
  hint = '↑↓ Enter',
): Promise<number> {
  let index = Math.min(Math.max(defaultIndex, 0), labels.length - 1)
  // `columns` is undefined or 0 when the terminal does not report its size.
  const width = () => Math.max((output.columns || 80) - 1, 10)
  const row = (label: string, i: number) => {
    const text = fitWidth(`${i === index ? '❯' : ' '} ${label}`, width() - 2)
    return `  ${i === index ? CYAN(text) : text}`
  }
  const render = (first: boolean) => {
    if (!first) output.write(`${ESC}${labels.length}A`)
    output.write(labels.map((l, i) => `${CLEAR_LINE}${row(l, i)}\n`).join(''))
  }

  return new Promise((resolve, reject) => {
    const wasRaw = input.isRaw ?? false
    emitKeypressEvents(input)
    input.setRawMode?.(true)
    input.resume()
    output.write(HIDE_CURSOR)
    output.write(`\n? ${fitWidth(question, width() - 2)} ${DIM(hint)}\n`)
    render(true)

    const finish = (err?: Error) => {
      input.off('keypress', onKey)
      input.setRawMode?.(wasRaw)
      input.pause()
      // Collapse the list into the answer.
      output.write(`${ESC}${labels.length}A`)
      for (let i = 0; i < labels.length; i++) output.write(`${CLEAR_LINE}\n`)
      output.write(`${ESC}${labels.length}A`)
      if (!err) output.write(`  ${CYAN(fitWidth(labels[index]!, width() - 2))}\n`)
      output.write(SHOW_CURSOR)
      if (err) reject(err)
      else resolve(index)
    }

    const onKey = (str: string | undefined, key: Key = {}) => {
      if (key.ctrl && (key.name === 'c' || key.name === 'd')) {
        const err = new Error('cancelled')
        err.name = 'AbortError'
        return finish(err)
      }
      if (key.name === 'return' || key.name === 'enter') return finish()
      if (key.name === 'up' || key.name === 'k' || (key.name === 'tab' && key.sequence === '\x1b[Z')) {
        index = (index - 1 + labels.length) % labels.length
      } else if (key.name === 'down' || key.name === 'j' || key.name === 'tab') {
        index = (index + 1) % labels.length
      } else if (key.name === 'home') {
        index = 0
      } else if (key.name === 'end') {
        index = labels.length - 1
      } else if (str && /^[1-9]$/.test(str) && Number(str) <= labels.length) {
        index = Number(str) - 1
      } else {
        return
      }
      render(false)
    }
    input.on('keypress', onKey)
  })
}
