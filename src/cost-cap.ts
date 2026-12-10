export function parseCostCap(value: string): number | null {
  const text = value.trim()
  if (text === '') return null
  if (!/^(?:\d+(?:\.\d{1,4})?|\.\d{1,4})$/.test(text)) return null
  const cap = Number(text)
  return cap >= 0.0001 && cap <= 1000 ? cap : null
}

export function costLimitReached(usd: number, cap: number | null): boolean {
  return cap !== null && usd >= cap
}

export function formatCost(usd: number, incomplete: boolean): string {
  return `$${usd.toFixed(4)} est.${incomplete ? ' (partial)' : ''}`
}
