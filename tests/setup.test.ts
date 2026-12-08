import { expect, it, vi } from 'vitest'
import { isAllowedWorker, validateDirectKeys, WORKER_ORIGINS } from '../src/setup'
import { ANTHROPIC_MESSAGES_URL, DEEPGRAM_LISTEN_URL, OPENAI_CHAT_URL } from '../src/providers'

const keys = { deepgramKey: 'test-speech-key', llmProvider: 'openai' as const, llmKey: 'test-chat-key' }
const json = (data: unknown) => new Response(JSON.stringify(data))

it('checks the live endpoints with a silent sample and canned text', async () => {
  for (const provider of ['openai', 'anthropic'] as const) {
    const f = vi.fn().mockResolvedValueOnce(json({})).mockResolvedValueOnce(json({
      choices: [{ message: { content: 'OK' } }], content: [{ text: 'OK' }],
    }))
    expect(await validateDirectKeys({ ...keys, llmProvider: provider }, f)).toBeNull()
    expect(f.mock.calls[0]?.[0]).toBe(DEEPGRAM_LISTEN_URL)
    expect(f.mock.calls[1]?.[0]).toBe(provider === 'openai' ? OPENAI_CHAT_URL : ANTHROPIC_MESSAGES_URL)
    expect(f.mock.calls[1]?.[1].body).toContain('Cue setup test')
    expect(f.mock.calls[1]?.[1].redirect).toBe('error')
  }
})

it('keeps keys out of errors even if a provider echoes them', async () => {
  const f = vi.fn().mockResolvedValueOnce(json({})).mockResolvedValueOnce(new Response(keys.llmKey, { status: 400 }))
  const error = await validateDirectKeys(keys, f)
  expect(error).toMatch(/OpenAI HTTP 400/)
  expect(error).not.toContain(keys.llmKey)
})

it('does not make a request with incomplete keys or the wrong provider', async () => {
  const f = vi.fn()
  expect(await validateDirectKeys({ ...keys, llmKey: '' }, f)).toMatch(/both provider keys/)
  expect(await validateDirectKeys({ ...keys, llmKey: 'sk-ant-key' }, f)).toMatch(/Select Anthropic/)
  expect(f).not.toHaveBeenCalled()
})

it('only accepts the packaged Worker origin', () => {
  expect(WORKER_ORIGINS).toEqual(['https://cue-worker.tullaipsu.workers.dev'])
  expect(isAllowedWorker(WORKER_ORIGINS[0]!)).toBe(true)
  expect(isAllowedWorker(WORKER_ORIGINS[0] + '/elsewhere')).toBe(false)
  expect(isAllowedWorker(WORKER_ORIGINS[0] + '.example.com')).toBe(false)
})
