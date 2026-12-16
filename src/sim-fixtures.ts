// Diarized Deepgram-shaped Worker responses for simulator-test mode.
// Kept as TS so `tsc` (include: src only) and Vite both resolve it.
// Mirror: tests/fixtures/diarized-stream.json

export interface SimWord {
  word: string
  punctuated_word: string
  start: number
  end: number
}

export interface SimUtterance {
  speaker: number
  text: string
  confidence: number
  start: number
  end: number
}

export interface SimChunk {
  text: string
  utterances: SimUtterance[]
  words: SimWord[]
  roles: Array<'self' | 'other' | 'unknown'>
}

export const SIM_CHUNKS = {
  twoSpeakers: {
    text: 'how was your day pretty good thanks',
    utterances: [
      { speaker: 0, text: 'how was your day', confidence: 0.95, start: 0.1, end: 1.2 },
      { speaker: 1, text: 'pretty good thanks', confidence: 0.94, start: 1.3, end: 2.4 },
    ],
    words: [
      { word: 'how', punctuated_word: 'how', start: 0.1, end: 0.3 },
      { word: 'was', punctuated_word: 'was', start: 0.35, end: 0.5 },
      { word: 'your', punctuated_word: 'your', start: 0.55, end: 0.75 },
      { word: 'day', punctuated_word: 'day', start: 0.8, end: 1.2 },
      { word: 'pretty', punctuated_word: 'pretty', start: 1.3, end: 1.6 },
      { word: 'good', punctuated_word: 'good', start: 1.65, end: 1.9 },
      { word: 'thanks', punctuated_word: 'thanks', start: 1.95, end: 2.4 },
    ],
    roles: ['other', 'other', 'other', 'other', 'other', 'other', 'other', 'other'],
  },
  midLineChange: {
    text: 'short then switch speakers mid thought',
    utterances: [
      { speaker: 0, text: 'short then', confidence: 0.9, start: 0.1, end: 1.0 },
      { speaker: 1, text: 'switch speakers mid thought', confidence: 0.9, start: 1.1, end: 2.4 },
    ],
    words: [
      { word: 'short', punctuated_word: 'short', start: 0.1, end: 0.5 },
      { word: 'then', punctuated_word: 'then', start: 0.55, end: 1.0 },
      { word: 'switch', punctuated_word: 'switch', start: 1.1, end: 1.4 },
      { word: 'speakers', punctuated_word: 'speakers', start: 1.45, end: 1.8 },
      { word: 'mid', punctuated_word: 'mid', start: 1.85, end: 2.0 },
      { word: 'thought', punctuated_word: 'thought', start: 2.05, end: 2.4 },
    ],
    roles: ['other', 'other', 'other', 'other', 'self', 'self', 'self', 'self'],
  },
  wearerQuestion: {
    text: 'Did I leave the stove on?',
    utterances: [
      { speaker: 0, text: 'Did I leave the stove on?', confidence: 0.93, start: 0.1, end: 2.3 },
    ],
    words: [
      { word: 'Did', punctuated_word: 'Did', start: 0.1, end: 0.3 },
      { word: 'I', punctuated_word: 'I', start: 0.35, end: 0.45 },
      { word: 'leave', punctuated_word: 'leave', start: 0.5, end: 0.8 },
      { word: 'the', punctuated_word: 'the', start: 0.85, end: 1.0 },
      { word: 'stove', punctuated_word: 'stove', start: 1.05, end: 1.5 },
      { word: 'on', punctuated_word: 'on?', start: 1.55, end: 2.3 },
    ],
    roles: ['self', 'self', 'self', 'self', 'self', 'self', 'self', 'self'],
  },
  otherQuestion: {
    text: 'What time is the meeting?',
    utterances: [
      { speaker: 0, text: 'What time is the meeting?', confidence: 0.96, start: 0.1, end: 2.3 },
    ],
    words: [
      { word: 'What', punctuated_word: 'What', start: 0.1, end: 0.35 },
      { word: 'time', punctuated_word: 'time', start: 0.4, end: 0.7 },
      { word: 'is', punctuated_word: 'is', start: 0.75, end: 0.9 },
      { word: 'the', punctuated_word: 'the', start: 0.95, end: 1.1 },
      { word: 'meeting', punctuated_word: 'meeting?', start: 1.15, end: 2.3 },
    ],
    roles: ['other', 'other', 'other', 'other', 'other', 'other', 'other', 'other'],
  },
  mixedSelfThenOtherQuestion: {
    text: 'I think what time is the meeting?',
    utterances: [
      { speaker: 0, text: 'I think what time is the meeting?', confidence: 0.92, start: 0.1, end: 2.3 },
    ],
    words: [
      { word: 'I', punctuated_word: 'I', start: 0.1, end: 0.3 },
      { word: 'think', punctuated_word: 'think', start: 0.35, end: 0.7 },
      { word: 'what', punctuated_word: 'what', start: 1.0, end: 1.2 },
      { word: 'time', punctuated_word: 'time', start: 1.25, end: 1.5 },
      { word: 'is', punctuated_word: 'is', start: 1.55, end: 1.7 },
      { word: 'the', punctuated_word: 'the', start: 1.75, end: 1.9 },
      { word: 'meeting', punctuated_word: 'meeting?', start: 1.95, end: 2.3 },
    ],
    roles: ['self', 'self', 'self', 'other', 'other', 'other', 'other', 'other'],
  },
  fallbackNonQuestionRemnant: {
    text: 'I think okay sure right',
    utterances: [
      { speaker: 0, text: 'I think okay sure right', confidence: 0.9, start: 0.1, end: 2.3 },
    ],
    words: [
      { word: 'I', punctuated_word: 'I', start: 0.1, end: 0.3 },
      { word: 'think', punctuated_word: 'think', start: 0.35, end: 0.7 },
      { word: 'okay', punctuated_word: 'okay', start: 1.4, end: 1.7 },
      { word: 'sure', punctuated_word: 'sure', start: 1.75, end: 2.0 },
      { word: 'right', punctuated_word: 'right', start: 2.05, end: 2.3 },
    ],
    roles: ['self', 'self', 'self', 'other', 'other', 'other', 'other', 'other'],
  },
  labelsOffPlain: {
    text: 'how was your day',
    utterances: [
      { speaker: 0, text: 'how was your day', confidence: 0.95, start: 0.1, end: 2.3 },
    ],
    words: [
      { word: 'how', punctuated_word: 'how', start: 0.1, end: 0.4 },
      { word: 'was', punctuated_word: 'was', start: 0.45, end: 0.7 },
      { word: 'your', punctuated_word: 'your', start: 0.75, end: 1.1 },
      { word: 'day', punctuated_word: 'day', start: 1.15, end: 2.3 },
    ],
    roles: ['other', 'other', 'other', 'other', 'other', 'other', 'other', 'other'],
  },
} as const satisfies Record<string, SimChunk>

export type SimChunkName = keyof typeof SIM_CHUNKS
