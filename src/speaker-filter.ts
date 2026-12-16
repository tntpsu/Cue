// Cue adaptation of HandsFree v0.5.0 / even-voice-shim filterWordsByRole.
// HandsFree drops words that sat on `other`-tagged audio before the gym
// grammar runs, then falls back to the full transcript if the filtered
// text does not parse. Cue keeps others' words and drops the wearer's
// (`self`) so "only answer questions from others" can ignore self-talk
// inside a mixed chunk. Confirmed-other mode still requires timed G2
// `other` evidence (see attribution.confirmedOther); this only shapes
// the text fed to question detection.

import { mixOver, type RoleMix, type RoleSpan } from './attribution'
import { isQuestion, type QuestionSensitivity } from './questions'

export interface TranscribedWord {
  word: string
  startMs: number
  endMs: number
}

export interface FilterWordsConfig {
  /** Share of a word's duration tagged `self` above which the word is dropped. */
  selfShare: number
}

export const DEFAULT_FILTER_WORDS: FilterWordsConfig = { selfShare: 0.5 }

export interface FilteredWords {
  text: string
  kept: number
  dropped: number
  mix: RoleMix
}

/** Drop words that fall mostly on `self`-tagged audio. Untagged (`unknown`)
 *  and other audio both keep their words, so the phone mic (all unknown)
 *  passes everything through. A word with no span under it is kept. */
export function filterWordsDropSelf(
  words: readonly TranscribedWord[],
  spans: readonly RoleSpan[],
  cfg: FilterWordsConfig = DEFAULT_FILTER_WORDS,
): FilteredWords {
  const kept: string[] = []
  let dropped = 0
  for (const w of words) {
    const m = mixOver(spans, w.startMs, w.endMs)
    const total = m.self + m.other + m.unknown
    if (total > 0 && m.self / total > cfg.selfShare) dropped += 1
    else kept.push(w.word)
  }
  const whole = spans.length
    ? mixOver(spans, spans[0]!.startMs, spans[spans.length - 1]!.endMs)
    : { self: 0, other: 0, unknown: 0 }
  return { text: kept.join(' '), kept: kept.length, dropped, mix: whole }
}

export function hasSelfAudio(spans: readonly RoleSpan[], minMs = 150): boolean {
  let self = 0
  for (const s of spans) if (s.role === 'self') self += s.endMs - s.startMs
  return self >= minMs
}

/** Deepgram times words in seconds from the top of the chunk. Prefer
 *  punctuated_word so numerals match the transcript. */
export function parseWords(raw: unknown): TranscribedWord[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: TranscribedWord[] = []
  for (const w of raw as Array<{
    word?: unknown
    punctuated_word?: unknown
    start?: unknown
    end?: unknown
  }>) {
    const token = typeof w?.punctuated_word === 'string' ? w.punctuated_word
      : typeof w?.word === 'string' ? w.word
      : null
    if (!token || typeof w.start !== 'number' || typeof w.end !== 'number') continue
    if (!Number.isFinite(w.start) || !Number.isFinite(w.end)) continue
    out.push({ word: token, startMs: Math.round(w.start * 1000), endMs: Math.round(w.end * 1000) })
  }
  return out.length > 0 ? out : undefined
}

export interface QuestionTextChoice {
  text: string
  filtered: boolean
  dropped: number
  kept: number
  full: string
  fallback: boolean
}

/**
 * Prefer others-only text for question detection. When word timings and
 * enough self audio exist, drop self-majority words first. If what remains
 * is empty or fails `isQuestion`, fall back to the full (already
 * utterance-gated) text — same safety valve as HandsFree's grammar path.
 */
export function chooseQuestionText(
  full: string,
  words: readonly TranscribedWord[] | undefined,
  roles: readonly RoleSpan[],
  sensitivity: QuestionSensitivity,
): QuestionTextChoice {
  const plain: QuestionTextChoice = {
    text: full, filtered: false, dropped: 0, kept: words?.length ?? 0, full, fallback: false,
  }
  if (!words || words.length === 0 || !hasSelfAudio(roles)) return plain
  const f = filterWordsDropSelf(words, roles)
  if (f.dropped === 0) return plain
  if (f.text.trim().length > 0 && isQuestion(f.text, sensitivity)) {
    return { text: f.text, filtered: true, dropped: f.dropped, kept: f.kept, full, fallback: false }
  }
  return { text: full, filtered: true, dropped: f.dropped, kept: f.kept, full, fallback: true }
}

/** Short caption tags that fit G2 line width; speaker ids are chunk-local. */
export function captionSpeakerTag(speaker: number): string {
  return `S${Math.max(1, Math.min(9, Math.floor(speaker) + 1))}`
}
