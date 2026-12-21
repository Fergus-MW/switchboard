import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const bridge = new URL('../plugins/switchboard/bridge.mjs', import.meta.url).pathname

// A fake gateway: SSE responses, sessions it can forget, and a key it can revoke.
function gateway() {
  const state = { sessions: new Set(), key: 'sb_good', inits: 0, next: 0 }
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.headers.authorization !== `Bearer ${state.key}`) return res.writeHead(401).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'bad key' } }))
    if (req.method === 'GET') return res.writeHead(405).end()
    if (req.method === 'DELETE') return res.writeHead(200).end()
    const message = JSON.parse(raw)
    let session = req.headers['mcp-session-id']
    if (message.method === 'initialize') {
      state.inits++
      session = `s${++state.next}`
      state.sessions.add(session)
    } else if (!state.sessions.has(session)) {
      return res.writeHead(404).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'gone' } }))
    }
    if (message.id === undefined) return res.writeHead(202).end()
    const result = message.method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '0' }, instructions: 'fake gateway' }
      : { echo: message.method, session }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': session })
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`)
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ state, server, url: `http://127.0.0.1:${server.address().port}` })))
}

function client(env) {
  const child = spawn(process.execPath, [bridge], {
    env: { ...process.env, SWITCHBOARD_CONFIG: join(mkdtempSync(join(tmpdir(), 'bridge-')), 'bridge.json'), ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const waiting = new Map()
  const notes = []
  let buffer = ''
  let id = 0
  child.stdout.on('data', chunk => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      if (waiting.has(message.id)) waiting.get(message.id)(message)
      else notes.push(message)
    }
  })
  return {
    notes,
    rpc: (method, params) => new Promise(resolve => {
      waiting.set(++id, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    }),
    close: () => new Promise(resolve => { child.on('exit', resolve); child.stdin.end() }),
  }
}

test('bridge proxies SSE, replays a lost session and falls back to setup on a revoked key', async () => {
  const fake = await gateway()
  const sb = client({ SWITCHBOARD_URL: fake.url, SWITCHBOARD_KEY: 'sb_good' })
  try {
    const init = await sb.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    assert.equal(init.result.instructions, 'fake gateway')
    assert.deepEqual((await sb.rpc('tools/list')).result, { echo: 'tools/list', session: 's1' })

    fake.state.sessions.clear()
    const replayed = await sb.rpc('tools/list')
    assert.deepEqual(replayed.result, { echo: 'tools/list', session: 's2' })
    assert.equal(fake.state.inits, 2)
    assert.ok(!sb.notes.some(note => note.id !== undefined), 'the replayed initialize response stays inside the bridge')

    fake.state.key = 'sb_other'
    const rejected = await sb.rpc('tools/call', { name: 'x', arguments: {} })
    assert.match(rejected.error.message, /rejected the agent key.*switchboard_setup/)
    assert.ok(sb.notes.some(note => note.method === 'notifications/tools/list_changed'))
    assert.deepEqual((await sb.rpc('tools/list')).result.tools.map(tool => tool.name), ['switchboard_setup'])
  } finally {
    await sb.close()
    fake.server.close()
  }
})
