import manifest from '../app.json'
import { PROVIDER_ORIGINS, suggestDirect, transcribeDirect, type DirectKeys, type FetchLike } from './providers'

const allowed = manifest.permissions.find(p => p.name === 'network')?.whitelist ?? []
export const WORKER_ORIGINS = allowed.filter(origin => !PROVIDER_ORIGINS.some(provider => provider === origin))

export function isAllowedWorker(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.href === url.origin + '/' && WORKER_ORIGINS.includes(url.origin)
  } catch {
    return false
  }
}

export async function validateDirectKeys(keys: DirectKeys, fetchImpl: FetchLike = fetch): Promise<string | null> {
  if (!keys.deepgramKey || !keys.llmKey) return 'Enter both provider keys, or clear both to use Worker or demo mode.'
  if (/\s/.test(keys.deepgramKey + keys.llmKey)) return 'API keys cannot contain spaces or line breaks.'
  if (keys.llmProvider === 'openai' && keys.llmKey.startsWith('sk-ant-')) return 'This looks like a Claude key. Select Anthropic.'
  const signal = AbortSignal.timeout(12_000)
  // Probe the same paid endpoints used in a session without opening the mic.
  const speech = await transcribeDirect(new Uint8Array(16_000), keys.deepgramKey, fetchImpl, signal)
  if (!speech.ok) return speech.error
  const llm = await suggestDirect({
    provider: keys.llmProvider, apiKey: keys.llmKey,
    systemPrompt: 'Reply with OK.', transcript: 'Cue setup test. No conversation data.', signal,
  }, fetchImpl)
  if (!llm.ok) return llm.error
  return llm.suggestions.some(s => s.trim()) ? null : 'AI provider returned no text. Check model access.'
}
