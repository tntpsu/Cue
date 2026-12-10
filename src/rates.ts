// USD estimates, not a bill. Legacy Nova-2 batch baseline; verify your plan.
// https://deepgram.com/blog/model-comparison-when-to-use-nova-2-vs-nova-3-for-devs
// https://deepgram.com/pricing
// https://platform.claude.com/docs/en/models/haiku-4-5/overview
// https://developers.openai.com/api/docs/pricing?latest-pricing=standard
export const RATES = {
  deepgramMinute: 0.0043,
  diarizationMinute: 0.0020,
  llm: {
    'claude-haiku-4-5': { input: 1, output: 5 },
    'gpt-4o-mini': { input: 0.25, output: 1 },
  },
} as const

export interface TokenUsage { model: string; input: number; output: number }

export function usageOf(model: string, input: unknown, output: unknown): TokenUsage | undefined {
  if (typeof input !== 'number' || typeof output !== 'number' ||
    !Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) return
  return { model, input, output }
}

export function tokenCost(usage?: TokenUsage): number | undefined {
  if (!usage || !Object.hasOwn(RATES.llm, usage.model)) return
  const rate = RATES.llm[usage.model as keyof typeof RATES.llm]
  return (usage.input * rate.input + usage.output * rate.output) / 1_000_000
}
