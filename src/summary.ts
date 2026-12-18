// Me-vs-Them conversation context + lightweight rolling summary.
//
// The suggestion prompt used to be only the other person's recent words
// (liveTranscript), with no memory of what the wearer said and nothing
// older than the ~1500-char window. This module keeps every attributed
// turn of the session, labels it Me:/Them:, keeps the most recent turns
// verbatim, and folds older turns into a compact rolling summary so the
// LLM knows what was already covered and doesn't repeat itself.
//
// Summarization is asynchronous and serialized (one request in flight).
// Callers never await it; suggestions use whatever summary is ready.

export type SpeakerSide = 'me' | 'them' | 'unknown'

export interface ContextTurn {
  side: SpeakerSide
  /** Deepgram speaker index within its chunk (0-based). */
  speaker: number
  text: string
}

export interface LabelOptions {
  /** Session has Deepgram speaker labels on: show Them [S1]/[S2]. */
  speakerLabels: boolean
}

/** "Me: …", "Them: …", "Them [S2]: …", or the bare text when unattributed. */
export function labelContextTurn(t: ContextTurn, opts: LabelOptions): string {
  const text = t.text.trim()
  const tag = opts.speakerLabels && Number.isInteger(t.speaker) && t.speaker >= 0 ? 'S' + (t.speaker + 1) : null
  if (t.side === 'me') return 'Me: ' + text
  if (t.side === 'them') return (tag ? 'Them [' + tag + ']' : 'Them') + ': ' + text
  return (tag ? '[' + tag + '] (speaker unknown): ' : '') + text
}

export function formatLabeledTurns(turns: readonly ContextTurn[], opts: LabelOptions): string {
  return turns.filter(t => t.text.trim().length > 0).map(t => labelContextTurn(t, opts)).join('\n')
}

export interface RollingSummaryOptions {
  /** Keep at most this many newest turns verbatim. */
  recentTurns?: number
  /** …and at most this many labeled characters verbatim. */
  recentChars?: number
  /** Start summarizing once this many turns have rolled off. */
  rollOffTurns?: number
  /** …or once rolled-off labeled text reaches this many characters. */
  rollOffChars?: number
  /** Hard cap on the stored summary. */
  maxSummaryChars?: number
  /** After a failed summary request, wait this long before retrying. */
  retryDelayMs?: number
  now?: () => number
}

export type SummarizeFn = (input: string) => Promise<{ ok: true; text: string } | { ok: false }>

export const SUMMARY_SYSTEM_PROMPT =
  'You compress an earlier part of a conversation for a conversation coach. ' +
  'Lines are labeled "Me:" (the person wearing the glasses) and "Them:" (other speakers). ' +
  'Merge the previous summary (if any) with the new older turns. ' +
  'Reply with 3-5 short bullet lines, at most 600 characters total, each starting with "- ". ' +
  'Cover: who said what (keep Me:/Them:), topics already covered so suggestions do not repeat them, and any open questions. ' +
  'No preamble.'

export const SUMMARY_MAX_TOKENS = 160

export function buildSummaryInput(previousSummary: string, rolledOff: readonly ContextTurn[], opts: LabelOptions): string {
  const prev = previousSummary.trim() ? 'Previous summary:\n' + previousSummary.trim() + '\n\n' : ''
  return prev + 'Older turns:\n' + formatLabeledTurns(rolledOff, opts)
}

/** Trim to maxChars on a line boundary where possible. */
export function capSummary(text: string, maxChars: number): string {
  const clean = text.replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).join('\n').trim()
  if (clean.length <= maxChars) return clean
  const cut = clean.slice(0, maxChars)
  const nl = cut.lastIndexOf('\n')
  return (nl > maxChars / 2 ? cut.slice(0, nl) : cut).trim()
}

export class RollingSummary {
  private turns: ContextTurn[] = []
  private rolledOff: ContextTurn[] = []
  private summaryText = ''
  private inFlight = false
  private generation = 0
  private retryAt = 0
  private failures = 0
  private opts: LabelOptions = { speakerLabels: false }
  private readonly recentTurns: number
  private readonly recentChars: number
  private readonly rollOffTurns: number
  private readonly rollOffChars: number
  private readonly maxSummaryChars: number
  private readonly retryDelayMs: number
  private readonly now: () => number

  constructor(o: RollingSummaryOptions = {}) {
    this.recentTurns = o.recentTurns ?? 8
    this.recentChars = o.recentChars ?? 1200
    this.rollOffTurns = o.rollOffTurns ?? 3
    this.rollOffChars = o.rollOffChars ?? 300
    this.maxSummaryChars = o.maxSummaryChars ?? 600
    this.retryDelayMs = o.retryDelayMs ?? 30_000
    this.now = o.now ?? (() => Date.now())
  }

  setLabelOptions(opts: LabelOptions): void { this.opts = { ...opts } }

  /** Record a turn; merges into the previous turn if same side and speaker. */
  addTurn(turn: ContextTurn): void {
    const text = turn.text.trim()
    if (!text) return
    const last = this.turns[this.turns.length - 1]
    if (last && last.side === turn.side && last.speaker === turn.speaker) {
      last.text = (last.text + ' ' + text).slice(-1000)
    } else {
      this.turns.push({ side: turn.side, speaker: turn.speaker, text: text.slice(-1000) })
    }
    this.rollOff()
  }

  private labeledLen(t: ContextTurn): number { return labelContextTurn(t, this.opts).length + 1 }

  private rollOff(): void {
    // Always keep the newest turn verbatim.
    while (this.turns.length > 1) {
      const chars = this.turns.reduce((n, t) => n + this.labeledLen(t), 0)
      if (this.turns.length <= this.recentTurns && chars <= this.recentChars) break
      this.rolledOff.push(this.turns.shift()!)
    }
    // Bound memory if summarization keeps failing for a long session.
    while (this.rolledOff.length > 200) this.rolledOff.shift()
  }

  recent(): ContextTurn[] { return this.turns.slice() }
  recentLabeled(): string { return formatLabeledTurns(this.turns, this.opts) }
  summary(): string { return this.summaryText }
  pendingRolledOff(): number { return this.rolledOff.length }
  isSummarizing(): boolean { return this.inFlight }
  failureCount(): number { return this.failures }

  shouldSummarize(): boolean {
    if (this.inFlight || this.rolledOff.length === 0) return false
    if (this.now() < this.retryAt) return false
    const chars = this.rolledOff.reduce((n, t) => n + this.labeledLen(t), 0)
    return this.rolledOff.length >= this.rollOffTurns || chars >= this.rollOffChars
  }

  /**
   * Kick off a summary if one is due. Never throws and never blocks the
   * caller beyond starting the request. Returns true if a request started.
   */
  maybeSummarize(summarize: SummarizeFn): boolean {
    if (!this.shouldSummarize()) return false
    const batch = this.rolledOff.slice()
    const input = buildSummaryInput(this.summaryText, batch, this.opts)
    const gen = this.generation
    this.inFlight = true
    void (async () => {
      let result: { ok: true; text: string } | { ok: false }
      try { result = await summarize(input) } catch { result = { ok: false } }
      if (gen !== this.generation) return // reset while in flight
      this.inFlight = false
      const text = result.ok ? capSummary(result.text, this.maxSummaryChars) : ''
      if (!result.ok || !text) {
        // Keep the previous summary and the rolled-off turns; retry later.
        this.failures++
        this.retryAt = this.now() + this.retryDelayMs
        return
      }
      this.summaryText = text
      this.rolledOff.splice(0, batch.length)
      this.retryAt = 0
    })()
    return true
  }

  /** New session / mic restart / clear. Late responses from before are ignored. */
  reset(): void {
    this.turns = []
    this.rolledOff = []
    this.summaryText = ''
    this.inFlight = false
    this.retryAt = 0
    this.failures = 0
    this.generation++
  }
}

/**
 * Assemble what the suggestion LLM sees. With no labeled context at all,
 * returns the legacy transcript unchanged so behaviour is identical.
 */
export function buildSuggestionTranscript(params: {
  summary: string
  recentLabeled: string
  /** Question-only mode: the detected question, kept as the thing to answer. */
  question?: string
  fallback: string
}): string {
  const summary = params.summary.trim()
  const recent = params.recentLabeled.trim()
  if (!summary && !recent) return params.fallback
  const parts: string[] = []
  if (summary) parts.push('Earlier conversation summary (Me = wearer, Them = other speakers):\n' + summary)
  if (recent) parts.push('Recent conversation (Me = wearer, Them = other speakers):\n' + recent)
  if (params.question && params.question.trim()) parts.push('Question to answer:\n' + params.question.trim())
  return parts.join('\n\n')
}
