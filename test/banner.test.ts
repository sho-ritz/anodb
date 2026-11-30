import { describe, expect, it } from 'vitest'
import { artRows, banner, cliVersion, colorLevel } from '../src/cli/banner.js'

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')

describe('anoDB banner', () => {
  it('draws anoDB as rows of equal width', () => {
    const rows = artRows()
    expect(rows).toHaveLength(6)
    const widths = new Set(rows.map((r) => [...r].length))
    expect(widths.size).toBe(1)
    // lowercase "ano" starts two rows below the uppercase "DB"
    expect(rows[0]!.trimStart().startsWith('██████╗')).toBe(true)
    expect(rows[0]!.startsWith('        ')).toBe(true)
  })

  it('is plain text without colour, with the tagline and version', () => {
    const out = banner({ level: 0, columns: 100, version: '1.2.3' })
    expect(out).not.toContain('\x1b[')
    expect(out).toContain(artRows()[2])
    expect(out).toContain('Absolutely No DB  v1.2.3')
  })

  it('paints a left-to-right cyan → purple gradient in truecolor, 256 and 16 colours', () => {
    const tc = banner({ level: 3, columns: 100 })
    const rgbs = [...tc.split('\n')[4]!.matchAll(/38;2;(\d+);(\d+);(\d+)m/g)].map((m) => m.slice(1).map(Number))
    expect(rgbs.length).toBeGreaterThan(20)
    const [r0, g0] = rgbs[0]!
    expect(g0).toBeGreaterThan(r0! + 80) // starts cyan (green + blue high, red low)…
    const [r1, g1, b1] = rgbs.at(-1)!
    expect(b1).toBe(255) // …ends purple (blue high, red above green)
    expect(r1).toBeGreaterThan(g1!)
    expect(strip(tc)).toBe(banner({ level: 0, columns: 100 }))

    expect(banner({ level: 2, columns: 100 })).toMatch(/\x1b\[38;5;\d+m/)
    const basic = banner({ level: 1, columns: 100 })
    expect(basic).toContain('\x1b[96m') // cyan
    expect(basic).toContain('\x1b[95m') // magenta
    expect(basic).not.toContain('\x1b[31m') // no red
  })

  it('falls back to a one-line logo in a narrow terminal', () => {
    const out = strip(banner({ level: 3, columns: 30, version: '1.2.3' }))
    expect(out.trim()).toBe('anoDB  Absolutely No DB  v1.2.3')
  })

  it('follows NO_COLOR / FORCE_COLOR and the terminal', () => {
    expect(colorLevel({ COLORTERM: 'truecolor' }, true)).toBe(3)
    expect(colorLevel({ TERM: 'xterm-256color' }, true)).toBe(2)
    expect(colorLevel({ TERM: 'xterm' }, true)).toBe(1)
    expect(colorLevel({ TERM: 'xterm-256color' }, false)).toBe(0)
    expect(colorLevel({ TERM: 'dumb' }, true)).toBe(0)
    expect(colorLevel({ NO_COLOR: '1', COLORTERM: 'truecolor' }, true)).toBe(0)
    expect(colorLevel({ FORCE_COLOR: '3' }, false)).toBe(3)
    expect(colorLevel({ FORCE_COLOR: '0', COLORTERM: 'truecolor' }, true)).toBe(0)
  })

  it('reads the package version', () => {
    expect(cliVersion()).toMatch(/^\d+\.\d+\.\d+/)
  })
})
