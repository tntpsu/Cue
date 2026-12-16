#!/usr/bin/env node
// Summarize caption latency for diarization on vs off from a Cue metrics export.
// Usage:
//   node scripts/caption-latency.mjs [path/to/cue-metrics.json]
//   npm run caption-latency -- --fixture
//
// Default with no args / --fixture: tests/fixtures/caption-latency.json (CI).
// Methodology: each session's sttP50Ms / sttP95Ms come from SessionMetrics
// (first PCM frame of a chunk → glasses display ack). Cohorts split on
// diarizedMinutes > 0. Run the same speaker script twice on G2 with labels
// on then off; export JSON from Session metrics; pass the file here.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_FIXTURE = join(HERE, '..', 'tests', 'fixtures', 'caption-latency.json')
const arg = process.argv[2]
const path = !arg || arg === '--fixture' ? DEFAULT_FIXTURE : arg

const raw = JSON.parse(readFileSync(path, 'utf8'))
const sessions = Array.isArray(raw?.sessions) ? raw.sessions : Array.isArray(raw) ? raw : []

function mid(xs) {
  if (!xs.length) return null
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

function cohort(diarized) {
  const matched = sessions.filter(r => {
    const samples = r.sttSamples ?? r.stt?.samples ?? 0
    const d = r.diarizedMinutes ?? 0
    return samples > 0 && (diarized ? d > 0 : d === 0)
  })
  const p50s = matched.map(r => r.sttP50Ms ?? r.stt?.p50Ms).filter(v => typeof v === 'number')
  const p95s = matched.map(r => r.sttP95Ms ?? r.stt?.p95Ms).filter(v => typeof v === 'number')
  const samples = matched.reduce((n, r) => n + (r.sttSamples ?? r.stt?.samples ?? 0), 0)
  return { sessions: matched.length, samples, p50Ms: mid(p50s), p95Ms: mid(p95s) }
}

const out = { labelsOn: cohort(true), labelsOff: cohort(false) }
console.log(JSON.stringify(out, null, 2))
if (out.labelsOn.p50Ms != null && out.labelsOff.p50Ms != null) {
  console.log(`p50 delta (on - off): ${out.labelsOn.p50Ms - out.labelsOff.p50Ms} ms`)
  console.log(`p95 delta (on - off): ${(out.labelsOn.p95Ms ?? 0) - (out.labelsOff.p95Ms ?? 0)} ms`)
}
