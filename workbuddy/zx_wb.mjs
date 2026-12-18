// WorkBuddy 本机模型网关客户端（走已登录 WorkBuddy 的账号积分，不用 API key）
// 通过 ~/.workbuddy/wbipc/endpoint.json 的命名管道握手，调 wb.request/http.fetch -> /v2/chat/completions（SSE）
import net from 'node:net'
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'

function wbConfigDir() {
  return process.env.WORKBUDDY_CONFIG_DIR || process.env.CODEBUDDY_CONFIG_DIR || path.join(process.env.USERPROFILE || process.env.HOME || '', '.workbuddy')
}

function readEndpoint() {
  const f = path.join(wbConfigDir(), 'wbipc', 'endpoint.json')
  const ep = JSON.parse(fs.readFileSync(f, 'utf8'))
  if (!ep || !ep.endpoint || !ep.ticket) throw new Error('wb-endpoint-invalid')
  return ep
}

function computeProof(side, tr, ticket) {
  const parts = [side === 'server' ? 'wbipc-s' : 'wbipc-c', String(tr.protocol), tr.endpoint, tr.clientNonce, tr.serverNonce]
  const bufs = parts.map((s) => {
    const b = Buffer.from(s, 'utf8')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length, 0)
    return Buffer.concat([len, b])
  })
  return crypto.createHmac('sha256', Buffer.from(ticket, 'utf8')).update(Buffer.concat(bufs)).digest('base64url')
}

function parseSse(text) {
  let content = ''
  let reasoning = ''
  let usage = null
  let err = null
  const lines = text.split(/\r?\n/)
  for (const l of lines) {
    if (!l.startsWith('data:')) continue
    const j = l.slice(5).trim()
    if (!j || j === '[DONE]') continue
    try {
      const o = JSON.parse(j)
      if (o.error) err = o.error
      if (o.usage) usage = o.usage
      const ch = o.choices && o.choices[0]
      const d = ch && ch.delta ? ch.delta : null
      if (d) {
        if (typeof d.content === 'string') content += d.content
        if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content
      }
    } catch {}
  }
  return { content, reasoning, usage, err }
}

export function wbChat({ messages, model = 'deepseek-v4.1-flash', maxTokens = 8192, temperature = 0, timeoutMs = 180000, stream = true }) {
  return new Promise((resolve, reject) => {
    let ep
    try { ep = readEndpoint() } catch (e) { reject(new Error('wb-endpoint: ' + (e && e.message))); return }
    const { endpoint, ticket } = ep
    const ticketId = crypto.createHash('sha256').update(ticket, 'utf8').digest('hex').slice(0, 16)
    const clientNonce = crypto.randomBytes(16).toString('base64url')
    const useStream = stream !== false
    const body = {
      model,
      stream: useStream,
      max_tokens: maxTokens,
      temperature,
      messages,
    }
    const sock = net.connect(endpoint)
    let buf = ''
    let settled = false
    let ch = null
    const finish = (err, val) => {
      if (settled) return
      settled = true
      try { sock.destroy() } catch {}
      if (err) reject(err)
      else resolve(val)
    }
    const timer = setTimeout(() => finish(new Error('wb-timeout')), timeoutMs)
    sock.on('connect', () => {
      sock.write(JSON.stringify({ type: 'session_hello', protocol_min: 1, protocol_max: 1, ticket_id: ticketId, client_nonce: clientNonce, client: { kind: 'external', id: 'yuejuan', version: '0.1' } }) + '\n')
    })
    sock.on('data', (d) => {
      buf += d.toString('utf8')
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        if (!line.trim()) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.type === 'session_challenge') {
          sock.write(JSON.stringify({ type: 'session_prove', client_proof: computeProof('client', { protocol: 1, endpoint, clientNonce, serverNonce: msg.server_nonce }, ticket) }) + '\n')
        } else if (msg.type === 'session_hello_ack') {
          sock.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'broker/GetPipe', params: { pipe: 'wb.request' } }) + '\n')
        } else if (msg.id === 2) {
          if (msg.error) { finish(new Error('wb-getpipe: ' + JSON.stringify(msg.error).slice(0, 300))); return }
          ch = msg.result && msg.result.channel
          if (!ch) { finish(new Error('wb-no-channel')); return }
          const params = {
            method: 'POST',
            path: '/v2/chat/completions',
            headers: { 'content-type': 'application/json', accept: useStream ? 'text/event-stream' : 'application/json' },
            body_b64: Buffer.from(JSON.stringify(body)).toString('base64'),
          }
          sock.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: ch + '/http.fetch', mode: 'call', params }) + '\n')
        } else if (msg.id === 3) {
          clearTimeout(timer)
          if (msg.error) { finish(new Error('wb-rpc: ' + JSON.stringify(msg.error).slice(0, 500))); return }
          const r = msg.result || {}
          const status = Number(r.status || 0)
          const txt = Buffer.from(r.body_b64 || '', 'base64').toString('utf8')
          if (status !== 200) { finish(new Error('wb-http-' + status + ': ' + txt.slice(0, 300))); return }
          const trimmed = txt.trim()
          if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            let o = null
            try { o = JSON.parse(trimmed) } catch {}
            if (Array.isArray(o) && o.length > 0 && o[0] && o[0].choices) o = o[0]
            if (o && !Array.isArray(o)) {
              if (o.error) { finish(new Error('wb-model: ' + JSON.stringify(o.error).slice(0, 300))); return }
              const m = o.choices && o.choices[0] && o.choices[0].message
              finish(null, {
                content: m ? String(m.content || '') : '',
                reasoning: m && m.reasoning_content ? String(m.reasoning_content) : '',
                usage: o.usage || null,
              })
              return
            }
          }
          const { content, reasoning, usage, err } = parseSse(txt)
          if (err) { finish(new Error('wb-model: ' + JSON.stringify(err).slice(0, 300))); return }
          finish(null, { content, reasoning, usage })
        }
      }
    })
    sock.on('error', (e) => { clearTimeout(timer); finish(e) })
    sock.on('close', () => { /* finish via timeout/events */ })
  })
}

export { parseSse }
