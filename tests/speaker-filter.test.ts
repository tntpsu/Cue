import { describe, expect, it } from 'vitest'
import type { RoleSpan } from '../src/attribution'
import {
  captionSpeakerTag,
  chooseQuestionText,
  filterWordsDropSelf,
  hasSelfAudio,
  parseWords,
  type TranscribedWord,
} from '../src/speaker-filter'

// 2.6 s clip: wearer speaks, guest asks over the end.
const roles: RoleSpan[] = [
  { startMs: 0, endMs: 1400, role: 'self' },
  { startMs: 1400, endMs: 2600, role: 'other' },
]
const words: TranscribedWord[] = [
  { word: 'I', startMs: 100, endMs: 300 },
  { word: 'think', startMs: 350, endMs: 700 },
  { word: 'what', startMs: 1500, endMs: 1700 },
  { word: 'time', startMs: 1750, endMs: 2000 },
  { word: 'is', startMs: 2050, endMs: 2200 },
  { word: 'it?', startMs: 2250, endMs: 2500 },
]

describe('filterWordsDropSelf', () => {
  it('drops words on self-tagged audio and keeps other words', () => {
    const f = filterWordsDropSelf(words, roles)
    expect(f.text).toBe('what time is it?')
    expect(f.dropped).toBe(2)
    expect(f.kept).toBe(4)
  })

  it('passes everything through on the phone mic (all unknown)', () => {
    const phone: RoleSpan[] = [{ startMs: 0, endMs: 2600, role: 'unknown' }]
    expect(filterWordsDropSelf(words, phone).dropped).toBe(0)
    expect(filterWordsDropSelf(words, phone).text).toBe('I think what time is it?')
  })

  it('keeps a word with no span under it', () => {
    expect(filterWordsDropSelf([{ word: 'late', startMs: 4000, endMs: 4200 }], roles).text).toBe('late')
  })
})

describe('hasSelfAudio', () => {
  it('needs at least 150 ms of self by default', () => {
    expect(hasSelfAudio(roles)).toBe(true)
    expect(hasSelfAudio([{ startMs: 0, endMs: 100, role: 'self' }])).toBe(false)
    expect(hasSelfAudio([])).toBe(false)
  })
})

describe('parseWords', () => {
  it('maps Deepgram seconds to ms and prefers punctuated_word', () => {
    expect(parseWords([
      { word: '2', punctuated_word: '2?', start: 1.2, end: 1.5 },
      { word: 'skip', start: 'x', end: 2 },
    ])).toEqual([{ word: '2?', startMs: 1200, endMs: 1500 }])
    expect(parseWords(undefined)).toBeUndefined()
    expect(parseWords([])).toBeUndefined()
  })
})

describe('chooseQuestionText', () => {
  it('prefers filtered text when it still parses as a question', () => {
    const c = chooseQuestionText('I think what time is it?', words, roles, 'medium')
    expect(c).toMatchObject({
      text: 'what time is it?',
      filtered: true,
      dropped: 2,
      fallback: false,
      full: 'I think what time is it?',
    })
  })

  it('falls back to the full text when the remnant is not a question', () => {
    const remnant: TranscribedWord[] = [
      { word: 'I', startMs: 100, endMs: 300 },
      { word: 'think', startMs: 350, endMs: 700 },
      { word: 'okay', startMs: 1500, endMs: 1800 },
      { word: 'sure', startMs: 1850, endMs: 2200 },
    ]
    const c = chooseQuestionText('I think okay sure', remnant, roles, 'medium')
    expect(c.fallback).toBe(true)
    expect(c.text).toBe('I think okay sure')
    expect(c.filtered).toBe(true)
  })

  it('leaves the full text alone without word timings or self audio', () => {
    expect(chooseQuestionText('what time?', undefined, roles, 'medium').filtered).toBe(false)
    expect(chooseQuestionText('what time?', words, [], 'medium').filtered).toBe(false)
  })
})

describe('captionSpeakerTag', () => {
  it('emits short S1–S9 tags', () => {
    expect(captionSpeakerTag(0)).toBe('S1')
    expect(captionSpeakerTag(1)).toBe('S2')
    expect(captionSpeakerTag(8)).toBe('S9')
    expect(captionSpeakerTag(99)).toBe('S9')
    expect(captionSpeakerTag(-3)).toBe('S1')
  })
})

describe('filterWordsDropSelf edge cases', () => {
  it('respects a custom selfShare threshold on a straddling word', () => {
    const straddle = [{ word: 'edge', startMs: 1200, endMs: 1700 }] // 200 self / 300 other
    expect(filterWordsDropSelf(straddle, roles).text).toBe('edge')
    expect(filterWordsDropSelf(straddle, roles, { selfShare: 0.3 }).text).toBe('')
  })

  it('can empty the text when every word was the wearer', () => {
    const onlySelf = words.slice(0, 2)
    const f = filterWordsDropSelf(onlySelf, roles)
    expect(f.text).toBe('')
    expect(f.dropped).toBe(2)
  })
})

describe('chooseQuestionText empty filtered remnant', () => {
  it('falls back when every word was dropped', () => {
    const onlySelf = words.slice(0, 2)
    const c = chooseQuestionText('I think', onlySelf, roles, 'medium')
    expect(c.fallback).toBe(true)
    expect(c.text).toBe('I think')
    expect(c.dropped).toBe(2)
  })
})
