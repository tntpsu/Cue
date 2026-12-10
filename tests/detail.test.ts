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
