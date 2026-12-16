import { describe, expect, it } from 'vitest'
import { CAPTION_LINE_MAX, SIM_SCENARIOS, isSimulatorTestMode } from '../src/sim-harness'
import { SIM_CHUNKS } from '../src/sim-fixtures'

describe('sim harness fixtures', () => {
  it('keeps every scenario chunk name resolvable', () => {
    for (const s of SIM_SCENARIOS) {
      for (const name of s.chunks) {
        expect(SIM_CHUNKS[name]).toBeTruthy()
        expect(SIM_CHUNKS[name].roles).toHaveLength(8)
        expect(SIM_CHUNKS[name].words.length).toBeGreaterThan(0)
        expect(SIM_CHUNKS[name].words.every(w => typeof w.punctuated_word === 'string')).toBe(true)
      }
    }
  })

  it('exports the caption line budget used by regression-speakers', () => {
    expect(CAPTION_LINE_MAX).toBe(76)
  })

  it('is inactive outside simulator-test mode (vitest)', () => {
    expect(isSimulatorTestMode()).toBe(false)
  })
})
