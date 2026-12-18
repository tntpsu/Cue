import { getTextWidth } from '@evenrealities/pretext'
import { expect, it } from 'vitest'
import { ANSWER_DETAIL, displayFrame, displayRows } from '../src/detail'
import { buildSystemPrompt } from '../src/providers'

it('applies distinct detail instructions after the mode prompt', () => {
  for (const detail of ['short', 'medium', 'detailed'] as const) {
    expect(buildSystemPrompt({ mode: 'trivia', detail })).toContain(ANSWER_DETAIL[detail].instruction)
  }
  expect(buildSystemPrompt({ mode: 'custom', customPrompt: 'x'.repeat(10000) })).toHaveLength(6000)
})

it('limits rows, display width and UTF-8 bytes for long Unicode input', () => {
  const raw = ('W😃長\n' + 'W'.repeat(80)).repeat(30)
  const rows = displayRows(raw, ANSWER_DETAIL.detailed.rows)
  expect(rows).toHaveLength(5)
  expect(rows.at(-1)).toMatch(/\.\.\.$/)
  expect(rows.every(row => getTextWidth(row) <= 550 && Buffer.byteLength(row) <= 110)).toBe(true)
  expect(rows.join('').toWellFormed()).toBe(rows.join(''))
  const frame = displayFrame(Array.from({ length: 12 }, () => raw))
  expect(frame.split('\n').length).toBeLessThanOrEqual(9)
  expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(900)
})

it('fits short, medium and detailed answers inside G2 row and byte limits', () => {
  const prose = 'The Treaty of Westphalia ended the Thirty Years War in 1648, reshaping European sovereignty and diplomatic borders across central Europe for centuries.'
  for (const detail of ['short', 'medium', 'detailed'] as const) {
    const rows = displayRows(prose.repeat(3), ANSWER_DETAIL[detail].rows)
    expect(rows.length).toBeLessThanOrEqual(ANSWER_DETAIL[detail].rows)
    expect(rows.at(-1)).toMatch(/\.\.\.$/ )
    for (const row of rows) {
      expect(getTextWidth(row), detail + ': ' + row).toBeLessThanOrEqual(550)
      expect(Buffer.byteLength(row), detail + ': ' + row).toBeLessThanOrEqual(110)
    }
  }
})

it('renders non-ASCII accented, Cyrillic, punctuation, CJK and emoji text cleanly without broken surrogates or control chars', () => {
  const samples = [
    'Café résumé naïve — “São Paulo” & Łódź… 22°C, €15.',
    'Вопрос: когда начинается встреча? Завтра в 10:00.',
    '日本語テスト：東京タワーの高さは333メートルです。😃🚀✨',
    'https://example.com/' + 'a'.repeat(160) + '?q=café',
    'Line\twith\u0000control\u0007chars\nand   spaces',
  ]
  for (const sample of samples) {
    for (const detail of ['short', 'medium', 'detailed'] as const) {
      const rows = displayRows(sample, ANSWER_DETAIL[detail].rows)
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.length).toBeLessThanOrEqual(ANSWER_DETAIL[detail].rows)
      for (const row of rows) {
        expect(getTextWidth(row)).toBeLessThanOrEqual(550)
        expect(Buffer.byteLength(row)).toBeLessThanOrEqual(110)
        expect(row.toWellFormed()).toBe(row)
        expect(row).not.toMatch(/[\u0000-\u001f\u007f]/)
      }
      const frame = displayFrame(['★ TRIVIA  ● LIVE', 'Cost: $0.0012 est.', ...rows, '[tap] toggle mic'])
      expect(frame.split('\n').length).toBeLessThanOrEqual(9)
      expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(900)
    }
  }
})
