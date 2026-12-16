import { expect, it } from 'vitest'
import { costLimitReached, formatCost, parseCostCap } from '../src/cost-cap'

it('accepts decimal USD caps and does not mistake invalid entries for a zero cap', () => {
  expect(parseCostCap(' .0001 ')).toBe(0.0001)
  expect(parseCostCap('1.23')).toBe(1.23)
  expect(parseCostCap('1000')).toBe(1000)
  for (const input of ['', '0', '-1', '1,5', '1e2', '0.00001', '1001', 'Infinity']) {
    expect(parseCostCap(input)).toBeNull()
  }
})

it('warns at the exact cap and distinguishes partial estimates', () => {
  expect(costLimitReached(0.1, null)).toBe(false)
  expect(costLimitReached(0.09999, 0.1)).toBe(false)
  expect(costLimitReached(0.1, 0.1)).toBe(true)
  expect(formatCost(0.1, true)).toBe('$0.1000 est. (partial)')
})
