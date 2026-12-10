import { expect, it } from 'vitest'
import { exportMetrics, SessionMetrics } from '../src/metrics'

it('uses bounded latency buckets, counts missing usage and calculates cost', () => {
  const m = new SessionMetrics()
  m.stt.add(10)
  m.stt.add(210)
  m.stt.add(5000)
  m.audioMinutes = 2
  m.diarizedMinutes = 1
  m.llmRequests = 2
  m.answer(40, { model: 'claude-haiku-4-5', input: 1000, output: 100 })
  m.answer(60)
  const record = m.snapshot(1, '', 'date', m.startedAt + 3600_000)
  expect(record).toMatchObject({ durationMs: 3600_000, displayFailures: 1, estimateIncomplete: true,
    stt: { samples: 3, p50Ms: 300, p95Ms: 5000 }, socketDrops: 0 })
  expect(record.estimatedUsd).toBeCloseTo(0.0121)
})

it('omits transcript by default and neutralizes spreadsheet formulas when opted in', () => {
  const row = new SessionMetrics().snapshot(0, '=private text', 'date')
  expect(exportMetrics([row], false, 'json')).not.toContain('private')
  expect(exportMetrics([row], false, 'csv')).not.toContain('transcript')
  expect(exportMetrics([row], true, 'json')).toContain('=private text')
  expect(exportMetrics([row], true, 'csv')).toContain(`"'=private text"`)
})
