import { RATES, tokenCost, type TokenUsage } from './rates'

class Latencies {
  private readonly bins = new Uint32Array(602)
  private count = 0
  add(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return
    this.bins[Math.min(601, Math.ceil(ms / 100))]!++
    this.count++
  }
  summary() {
    const percentile = (p: number) => {
      if (!this.count) return null
      let cumulative = 0
      for (let i = 0; i < this.bins.length; i++) {
        cumulative += this.bins[i]!
        if (cumulative >= Math.ceil(this.count * p)) return i * 100
      }
      return null
    }
    return { samples: this.count, p50Ms: percentile(0.5), p95Ms: percentile(0.95) }
  }
}

export class SessionMetrics {
  readonly startedAt = Date.now()
  readonly stt = new Latencies()
  readonly llm = new Latencies()
  sttRequests = 0
  sttFailures = 0
  audioMinutes = 0
  diarizedMinutes = 0
  llmRequests = 0
  /** Subset of llmRequests spent on rolling conversation summaries. */
  summaryRequests = 0
  missingUsage = 0
  llmUsd = 0
  questionsDetected = 0
  questionsAnswered = 0

  llmResponses = 0
  answer(ms: number, usage?: TokenUsage, classify = false) {
    if (!classify) this.llm.add(ms)
    this.llmResponses++
    const cost = tokenCost(usage)
    if (cost === undefined) this.missingUsage++
    else this.llmUsd += cost
  }

  estimatedUsd() {
    return this.audioMinutes * RATES.deepgramMinute + this.diarizedMinutes * RATES.diarizationMinute + this.llmUsd
  }

  estimateIncomplete() {
    return this.missingUsage > 0 || this.sttFailures > 0 || this.llmRequests > this.llmResponses
  }

  snapshot(displayFailures: number, transcript: string, mode: string, endedAt = Date.now()) {
    return {
      startedAt: this.startedAt, durationMs: Math.max(0, endedAt - this.startedAt), mode,
      stt: this.stt.summary(), llm: this.llm.summary(),
      sttRequests: this.sttRequests, sttFailures: this.sttFailures, llmRequests: this.llmRequests, summaryRequests: this.summaryRequests,
      transport: 'http-batch', socketDrops: 0, socketReconnects: 0,
      displayFailures, questionsDetected: this.questionsDetected, questionsAnswered: this.questionsAnswered,
      audioMinutes: this.audioMinutes, diarizedMinutes: this.diarizedMinutes,
      estimatedUsd: this.estimatedUsd(),
      estimateIncomplete: this.estimateIncomplete(),
      transcript: transcript.slice(-1500),
    }
  }
}

export type MetricsRecord = ReturnType<SessionMetrics['snapshot']>

/** Compare caption (STT) latency across sessions with diarization on vs off.
 *  Cohorts use `diarizedMinutes > 0` (labels/diarize charged for that session). */
export function compareCaptionLatency(records: readonly MetricsRecord[]) {
  const mid = (xs: number[]) => {
    if (!xs.length) return null
    const sorted = [...xs].sort((a, b) => a - b)
    return sorted[Math.floor((sorted.length - 1) / 2)]!
  }
  const cohort = (diarized: boolean) => {
    const matched = records.filter(r => r.stt.samples > 0 && (diarized ? r.diarizedMinutes > 0 : r.diarizedMinutes === 0))
    return {
      sessions: matched.length,
      samples: matched.reduce((n, r) => n + r.stt.samples, 0),
      p50Ms: mid(matched.map(r => r.stt.p50Ms).filter((v): v is number => v != null)),
      p95Ms: mid(matched.map(r => r.stt.p95Ms).filter((v): v is number => v != null)),
    }
  }
  return { labelsOn: cohort(true), labelsOff: cohort(false) }
}

export function exportMetrics(records: MetricsRecord[], includeTranscript: boolean, format: 'json' | 'csv'): string {
  const rows = records.map(({ transcript, stt, llm, ...numbers }) => ({
    ...numbers, sttSamples: stt.samples, sttP50Ms: stt.p50Ms, sttP95Ms: stt.p95Ms,
    llmSamples: llm.samples, llmP50Ms: llm.p50Ms, llmP95Ms: llm.p95Ms,
    ...(includeTranscript ? { transcript } : {}),
  }))
  if (format === 'json') return JSON.stringify({ schemaVersion: 1, sessions: rows }, null, 2)
  if (!rows[0]) return ''
  const cell = (v: unknown) => {
    const value = String(v ?? '')
    // Keep transcribed data inert when opened in a spreadsheet.
    const safe = typeof v === 'string' && /^[\s]*[=+\-@\t\r\n]/.test(value) ? "'" + value : value
    return '"' + safe.replaceAll('"', '""') + '"'
  }
  return [Object.keys(rows[0]).join(','), ...rows.map(row => Object.values(row).map(cell).join(','))].join('\r\n')
}
