import { once } from 'node:events'
import { expect, it } from 'vitest'
import { createAgentSpike } from '../scripts/even-ai-spike.mjs'

it('requires authentication and answers the two Even AI protocol routes', async () => {
  const token = 'a-private-fixture-token-not-for-production'
  const server = createAgentSpike(token).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/v1`
  const headers = { Authorization: `Bearer ${token}` }
  try {
    expect((await fetch(url + '/models')).status).toBe(401)
    expect(await (await fetch(url + '/models', { headers })).json()).toMatchObject({ object: 'list', data: [{ id: 'cue-spike' }] })
    const result = await fetch(url + '/chat/completions', {
      method: 'POST', headers, body: JSON.stringify({ model: 'openclaw', messages: [{ role: 'user', content: 'What do I say next?' }] }),
    })
    expect(result.status).toBe(200)
    expect((await result.json()).choices[0].message.content).toMatch(/^Cue test:/)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
