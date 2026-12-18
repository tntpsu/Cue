import { describe, expect, it, vi } from 'vitest'
import {
  RollingSummary, buildSuggestionTranscript, buildSummaryInput, capSummary,
  formatLabeledTurns, labelContextTurn, type ContextTurn,
} from '../src/summary'

const tick = () => new Promise(r => setTimeout(r, 0))
const plain = { speakerLabels: false }
const labeled = { speakerLabels: true }

describe('Me:/Them: turn labeling', () => {
  it('labels wearer turns Me: and other turns Them:', () => {
    expect(labelContextTurn({ side: 'me', speaker: 0, text: 'hi there' }, plain)).toBe('Me: hi there')
    expect(labelContextTurn({ side: 'them', speaker: 1, text: 'hello' }, plain)).toBe('Them: hello')
  })
  it('adds Deepgram speaker tags to Them when labels are on', () => {
    expect(labelContextTurn({ side: 'them', speaker: 0, text: 'a' }, labeled)).toBe('Them [S1]: a')
    expect(labelContextTurn({ side: 'them', speaker: 1, text: 'b' }, labeled)).toBe('Them [S2]: b')
    expect(labelContextTurn({ side: 'me', speaker: 1, text: 'c' }, labeled)).toBe('Me: c')
  })
  it('falls back cleanly when unattributed', () => {
    expect(labelContextTurn({ side: 'unknown', speaker: 0, text: 'x' }, plain)).toBe('x')
    expect(labelContextTurn({ side: 'unknown', speaker: 2, text: 'x' }, labeled)).toBe('[S3] (speaker unknown): x')
  })
  it('formats multiple turns one per line and skips blanks', () => {
    const turns: ContextTurn[] = [
      { side: 'me', speaker: 0, text: 'one' },
      { side: 'them', speaker: 1, text: '  ' },
      { side: 'them', speaker: 1, text: 'two' },
    ]
    expect(formatLabeledTurns(turns, plain)).toBe('Me: one\nThem: two')
  })
})

describe('prompt assembly', () => {
  it('returns the legacy transcript unchanged when there is no labeled context', () => {
    expect(buildSuggestionTranscript({ summary: '', recentLabeled: '', fallback: 'legacy' })).toBe('legacy')
  })
  it('includes the rolling summary, recent labeled turns, and the question when given', () => {
    const out = buildSuggestionTranscript({
      summary: '- Me: talked about hiking',
      recentLabeled: 'Them: what next?',
      question: 'what next?',
      fallback: 'what next?',
    })
    expect(out).toContain('Earlier conversation summary (Me = wearer, Them = other speakers):\n- Me: talked about hiking')
    expect(out).toContain('Recent conversation (Me = wearer, Them = other speakers):\nThem: what next?')
    expect(out).toContain('Question to answer:\nwhat next?')
  })
  it('builds summary input from the previous summary plus rolled-off labeled turns', () => {
    const input = buildSummaryInput('- old', [{ side: 'me', speaker: 0, text: 'a' }, { side: 'them', speaker: 1, text: 'b' }], labeled)
    expect(input).toBe('Previous summary:\n- old\n\nOlder turns:\nMe: a\nThem [S2]: b')
  })
  it('caps summaries at the char limit on a line boundary', () => {
    const text = ['- ' + 'a'.repeat(200), '- ' + 'b'.repeat(200), '- ' + 'c'.repeat(200), '- ' + 'd'.repeat(200)].join('\n')
    const capped = capSummary(text, 600)
    expect(capped.length).toBeLessThanOrEqual(600)
    expect(capped.endsWith('b')).toBe(true)
  })
})

function fill(rs: RollingSummary, n: number, len = 20) {
  for (let i = 0; i < n; i++) {
    rs.addTurn({ side: i % 2 ? 'them' : 'me', speaker: i % 2, text: ('t' + i + ' ').padEnd(len, 'x') })
  }
}

describe('rolling summary lifecycle', () => {
  it('keeps recent turns verbatim and rolls older ones off after the turn window', () => {
    const rs = new RollingSummary({ recentTurns: 4 })
    fill(rs, 6)
    expect(rs.recent()).toHaveLength(4)
    expect(rs.pendingRolledOff()).toBe(2)
    expect(rs.recentLabeled()).toContain('t5')
    expect(rs.recentLabeled()).not.toContain('t0 ')
  })

  it('rolls off by character budget too', () => {
    const rs = new RollingSummary({ recentTurns: 50, recentChars: 120 })
    fill(rs, 8, 40)
    expect(rs.recent().length).toBeLessThan(8)
    expect(rs.pendingRolledOff()).toBeGreaterThan(0)
  })

  it('does not summarize before the roll-off threshold', async () => {
    const rs = new RollingSummary({ recentTurns: 4, rollOffTurns: 3, rollOffChars: 10_000 })
    const fn = vi.fn(async () => ({ ok: true as const, text: '- s' }))
    fill(rs, 6) // 2 rolled off
    expect(rs.maybeSummarize(fn)).toBe(false)
    expect(fn).not.toHaveBeenCalled()
    fill(rs, 1) // 3 rolled off
    expect(rs.maybeSummarize(fn)).toBe(true)
    await tick()
    expect(rs.summary()).toBe('- s')
    expect(rs.pendingRolledOff()).toBe(0)
  })

  it('serializes: at most one summary request in flight', async () => {
    const rs = new RollingSummary({ recentTurns: 2, rollOffTurns: 1 })
    let resolve!: (v: { ok: true; text: string }) => void
    const fn = vi.fn(() => new Promise<{ ok: true; text: string }>(r => { resolve = r }))
    fill(rs, 5)
    expect(rs.maybeSummarize(fn)).toBe(true)
    fill(rs, 3)
    expect(rs.maybeSummarize(fn)).toBe(false)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(rs.isSummarizing()).toBe(true)
    resolve({ ok: true, text: '- first' })
    await tick()
    expect(rs.isSummarizing()).toBe(false)
    expect(rs.summary()).toBe('- first')
    // Turns that rolled off during the request are summarized next, with the previous summary.
    expect(rs.maybeSummarize(fn)).toBe(true)
    expect(fn).toHaveBeenCalledTimes(2)
    expect(fn.mock.calls[1]![0]).toContain('Previous summary:\n- first')
  })

  it('caps the stored summary', async () => {
    const rs = new RollingSummary({ recentTurns: 2, rollOffTurns: 1, maxSummaryChars: 600 })
    fill(rs, 4)
    rs.maybeSummarize(async () => ({ ok: true, text: Array.from({ length: 20 }, (_, i) => '- bullet ' + i + ' ' + 'y'.repeat(60)).join('\n') }))
    await tick()
    expect(rs.summary().length).toBeLessThanOrEqual(600)
    expect(rs.summary().length).toBeGreaterThan(0)
  })

  it('keeps the previous summary on failure and retries only after the delay', async () => {
    let now = 1_000
    const rs = new RollingSummary({ recentTurns: 2, rollOffTurns: 1, retryDelayMs: 5_000, now: () => now })
    fill(rs, 4)
    rs.maybeSummarize(async () => ({ ok: true, text: '- good' }))
    await tick()
    expect(rs.summary()).toBe('- good')
    fill(rs, 3)
    const pending = rs.pendingRolledOff()
    rs.maybeSummarize(async () => ({ ok: false }))
    await tick()
    expect(rs.summary()).toBe('- good')
    expect(rs.pendingRolledOff()).toBe(pending)
    expect(rs.failureCount()).toBe(1)
    const fn = vi.fn(async () => ({ ok: true as const, text: '- recovered' }))
    expect(rs.maybeSummarize(fn)).toBe(false)
    now += 5_001
    expect(rs.maybeSummarize(fn)).toBe(true)
    await tick()
    expect(rs.summary()).toBe('- recovered')
  })

  it('treats a thrown summarizer as a silent failure', async () => {
    const rs = new RollingSummary({ recentTurns: 2, rollOffTurns: 1 })
    fill(rs, 4)
    rs.maybeSummarize(async () => { throw new Error('network') })
    await tick()
    expect(rs.isSummarizing()).toBe(false)
    expect(rs.failureCount()).toBe(1)
  })

  it('reset clears everything and ignores a late in-flight response', async () => {
    const rs = new RollingSummary({ recentTurns: 2, rollOffTurns: 1 })
    let resolve!: (v: { ok: true; text: string }) => void
    fill(rs, 5)
    rs.maybeSummarize(() => new Promise(r => { resolve = r }))
    rs.reset()
    resolve({ ok: true, text: '- stale' })
    await tick()
    expect(rs.summary()).toBe('')
    expect(rs.recent()).toHaveLength(0)
    expect(rs.pendingRolledOff()).toBe(0)
    expect(rs.isSummarizing()).toBe(false)
  })

  it('merges consecutive turns from the same side and speaker', () => {
    const rs = new RollingSummary()
    rs.addTurn({ side: 'them', speaker: 1, text: 'hello' })
    rs.addTurn({ side: 'them', speaker: 1, text: 'there' })
    rs.addTurn({ side: 'me', speaker: 0, text: 'hi' })
    expect(rs.recentLabeled()).toBe('Them: hello there\nMe: hi')
  })
})
