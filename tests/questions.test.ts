import { expect, it } from 'vitest'
import fixtures from './fixtures/questions.json'
import { classifierAnswer, isQuestion } from '../src/questions'

it('measures precision and recall on labeled caption snippets', () => {
  const counts = { tp: 0, fp: 0, fn: 0 }
  for (const [text, expected] of fixtures) {
    const actual = isQuestion(String(text), 'medium')
    if (actual && expected) counts.tp++
    else if (actual) counts.fp++
    else if (expected) counts.fn++
  }
  expect(counts).toEqual({ tp: 6, fp: 0, fn: 2 })
  expect(counts.tp / (counts.tp + counts.fp)).toBe(1)
  expect(counts.tp / (counts.tp + counts.fn)).toBe(0.75)
})

it('supports punctuation-only and inclusive rules and rejects malformed AI output', () => {
  expect(isQuestion('Where is it', 'low')).toBe(false)
  expect(isQuestion('Where is it?', 'low')).toBe(true)
  expect(isQuestion('Any questions', 'high')).toBe(true)
  expect(classifierAnswer(['YES'])).toBe(true)
  expect(classifierAnswer(['NO'])).toBe(false)
  expect(classifierAnswer(['Maybe yes'])).toBeNull()
  expect(classifierAnswer(['YES', 'NO'])).toBeNull()
})
