import { getTextWidth } from '@evenrealities/pretext'

export const ANSWER_DETAIL = {
  short: { rows: 2, instruction: 'Give one direct answer, at most 12 words.' },
  medium: { rows: 4, instruction: 'Give a direct answer and one useful supporting detail, at most 35 words total.' },
  detailed: { rows: 5, instruction: 'Give the direct answer first, then concise reasoning or up to three useful points, at most 55 words total.' },
} as const
export type AnswerDetail = keyof typeof ANSWER_DETAIL

export function isAnswerDetail(value: unknown): value is AnswerDetail {
  return typeof value === 'string' && Object.hasOwn(ANSWER_DETAIL, value)
}

const encoder = new TextEncoder()
const ROW_PIXELS = 550
const ROW_BYTES = 110
const FRAME_ROWS = 9
const FRAME_BYTES = 900

function fits(value: string): boolean {
  return getTextWidth(value) <= ROW_PIXELS && encoder.encode(value).length <= ROW_BYTES
}

export function displayRows(raw: string, maxRows: number): string[] {
  const chars = Array.from(raw.replace(/\s+/gu, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim()).slice(0, 1024)
  const rows: string[] = []
  let line = ''
  for (let i = 0; i < chars.length;) {
    const ch = chars[i]!
    if (fits(line + ch)) {
      line += ch
      i++
      continue
    }
    if (rows.length + 1 === maxRows) {
      let prefix = Array.from(line.trimEnd())
      while (prefix.length && !fits(prefix.join('') + '...')) prefix.pop()
      return [...rows, prefix.join('').trimEnd() + '...']
    }
    const split = line.lastIndexOf(' ')
    if (split > 0) {
      rows.push(line.slice(0, split))
      line = line.slice(split + 1)
    } else {
      rows.push(line)
      line = ''
    }
  }
  if (line) rows.push(line)
  return rows
}

export function displayFrame(lines: string[]): string {
  const rows = lines.slice(0, FRAME_ROWS).map(s => displayRows(s, 1)[0] ?? '')
  while (encoder.encode(rows.join('\n')).length > FRAME_BYTES) rows.pop()
  return rows.join('\n')
}
