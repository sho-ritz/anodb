import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { fitWidth, selectWithKeys } from '../src/cli/select.js'

const UP = '\x1b[A'
const DOWN = '\x1b[B'
const ENTER = '\r'
const CTRL_C = '\x03'

/** A fake raw-mode terminal: keys are typed one chunk at a time, output is recorded. */
function terminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    rawModes: [] as boolean[],
    setRawMode(mode: boolean) {
      this.isRaw = mode
      this.rawModes.push(mode)
      return this
    },
  })
  let out = ''
  const output = { columns: 40, write: (s: string) => void (out += s) }
  const type = async (...keys: string[]) => {
    for (const k of keys) {
      input.write(k)
      await new Promise((r) => setImmediate(r))
    }
  }
  // eslint-disable-next-line no-control-regex
  const text = () => out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
  return { input, output, type, text }
}

describe('arrow-key select', () => {
  const labels = ['SQLite', 'PGlite', 'PostgreSQL server']

  it('starts at the default and moves with ↑ / ↓ (wrapping around)', async () => {
    const t = terminal()
    const picked = selectWithKeys(t.input, t.output, 'Database?', labels, 1)
    await t.type(DOWN, DOWN, UP, ENTER) // 1 → 2 → 0 → 2
    expect(await picked).toBe(2)
    expect(t.input.rawModes).toEqual([true, false]) // raw mode restored
    expect(t.text()).toContain('? Database?')
    expect(t.text()).toMatch(/PostgreSQL server\n$/) // collapsed to the answer
  })

  it('Enter right away accepts the default', async () => {
    const t = terminal()
    const picked = selectWithKeys(t.input, t.output, 'Q', labels, 1)
    await t.type(ENTER)
    expect(await picked).toBe(1)
  })

  it('a digit jumps to that choice; j / k move too', async () => {
    const t = terminal()
    const picked = selectWithKeys(t.input, t.output, 'Q', labels, 0)
    await t.type('3', 'k', ENTER)
    expect(await picked).toBe(1)

    const t2 = terminal()
    const picked2 = selectWithKeys(t2.input, t2.output, 'Q', labels, 0)
    await t2.type('9', 'j', ENTER) // out-of-range digit is ignored
    expect(await picked2).toBe(1)
  })

  it('Ctrl+C rejects with AbortError and restores the terminal', async () => {
    const t = terminal()
    const picked = selectWithKeys(t.input, t.output, 'Q', labels, 0)
    const settled = picked.catch((e: Error) => e)
    await t.type(CTRL_C)
    expect(((await settled) as Error).name).toBe('AbortError')
    expect(t.input.rawModes).toEqual([true, false])
  })

  it('cuts long rows to the terminal width, counting wide characters as 2 columns', () => {
    expect(fitWidth('abc', 3)).toBe('abc')
    expect(fitWidth('abcdef', 4)).toBe('abc…')
    expect(fitWidth('日本語です', 6)).toBe('日本…')
    expect(fitWidth('日本語', 6)).toBe('日本語')
  })
})
