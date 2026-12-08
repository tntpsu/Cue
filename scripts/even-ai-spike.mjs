import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

const digest = value => createHash('sha256').update(value).digest()

export function createAgentSpike(token) {
  if (!token || token.length < 32 || /\s/.test(token)) throw new Error('Set a strong CUE_AGENT_TOKEN (32+ characters).')
  const expected = digest(`Bearer ${token}`)
  return createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
      return send(401, { error: 'Unauthorized' })
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      return send(200, { object: 'list', data: [{ id: 'cue-spike' }] })
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return send(404, { error: 'Not found' })
    let body = ''
    try {
      req.setEncoding('utf8')
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        body += chunk
        if (Buffer.byteLength(body) > 8192) {
          req.resume()
          return send(413, { error: 'Input too large' })
        }
      }
      const { messages } = JSON.parse(body)
      const question = Array.isArray(messages) && messages.at(-1)?.role === 'user' && messages.at(-1)?.content
      if (typeof question !== 'string' || !question.trim()) return send(400, { error: 'Expected a question' })
    } catch {
      return send(400, { error: 'Invalid input' })
    }
    return send(200, { choices: [{ message: { role: 'assistant', content: 'Cue test: Try asking an open-ended follow-up.' } }] })
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const host = process.env.CUE_AGENT_HOST || '127.0.0.1'
  const port = Number(process.env.CUE_AGENT_PORT || 8795)
  createAgentSpike(process.env.CUE_AGENT_TOKEN).listen(port, host, () => console.log(`Cue spike listening at ${host}:${port}`))
}
