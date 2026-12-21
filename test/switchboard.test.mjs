import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, ResourceUpdatedNotificationSchema, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import pg from 'pg'
import { agentKey, digest, seal, settings } from '../dist/domain.js'
import { Store } from '../dist/store.js'
import { Catalog } from '../dist/catalog.js'
import { application } from '../dist/http.js'
import { remoteFixture } from './upstream-fixture.mjs'

const database = process.env.TEST_DATABASE_URL
const groupUrl = (workspace, group = 'main') => '/workspaces/' + workspace + '/groups/' + group
const engineering = groupUrl('engineering')
const sales = groupUrl('sales')

function notification(client, schema, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for ' + schema.shape.method.value)), 4000)
    client.setNotificationHandler(schema, event => {
      if (!predicate(event.params)) return
      clearTimeout(timer)
      resolve(event)
    })
  })
}

async function boot(options) {
  const config = settings()
  const app = await application(config, options)
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve))
  config.publicUrl.port = String(app.server.address().port)
  if (config.oauthCallback?.hostname === config.publicUrl.hostname) config.oauthCallback.port = config.publicUrl.port
  return { ...app, origin: config.publicUrl.origin }
}

async function connect(origin, token, onStream = () => {}) {
  const client = new Client({ name: 'switchboard-integration', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', origin), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
    fetch: async (input, init) => {
      const response = await fetch(input, init)
      if (init?.method === 'GET' && response.ok) onStream()
      return response
    },
  })
  await client.connect(transport, { timeout: 5000 })
  return { client, transport }
}

async function tool(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 })
  assert.equal(result.isError, undefined, JSON.stringify(result))
  return result.structuredContent
}

function adminApi(origin, adminToken) {
  let cookie
  return async (path, options = {}) => {
    const { method = 'GET', data, status = 200, headers = {} } = options
    const response = await fetch(origin + '/api' + path, {
      method,
      headers: {
        ...(cookie && { Cookie: cookie }),
        ...(method !== 'GET' && { Origin: origin }),
        ...(data !== undefined && { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    const session = response.headers.get('set-cookie')
    if (session) {
      assert.match(session, /HttpOnly; SameSite=Strict/)
      assert.ok(!session.includes(adminToken))
      cookie = session.split(';')[0]
    }
    return result
  }
}

async function inboxUri(client) {
  const { resources } = await client.listResources()
  const inbox = resources.find(resource => resource.uri.startsWith('switchboard-inbox:'))
  assert.ok(inbox)
  return inbox.uri
}

test('routes group connections and group topics through real MCP clients and persists configuration', { timeout: 60000 }, async t => {
  assert.ok(database, 'Set TEST_DATABASE_URL to a PostgreSQL database available for integration tests.')
  const db = new pg.Pool({ connectionString: database })
  const schema = 'test_' + randomBytes(8).toString('hex')
  await db.query('CREATE SCHEMA ' + schema)
  const connection = new URL(database)
  connection.searchParams.set('options', '-c search_path=' + schema)
  const dir = await mkdtemp(join(tmpdir(), 'switchboard-suite-'))
  const configFile = join(dir, 'stdio.json')
  await writeFile(configFile, JSON.stringify({
    local: { command: process.execPath, args: [fileURLToPath(new URL('./upstream-fixture.mjs', import.meta.url))] },
  }))
  const token = randomBytes(32).toString('hex')
  const upstreamToken = randomBytes(32).toString('hex')
  Object.assign(process.env, {
    DATABASE_URL: connection.href, ADMIN_TOKEN: token, ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    PUBLIC_URL: 'http://127.0.0.1', TOPIC_RETENTION: '10', STDIO_CONFIG: configFile,
  })
  const upstream = await remoteFixture(upstreamToken)
  let app = await boot()
  let api = adminApi(app.origin, token)
  const clients = []
  t.after(async () => {
    await Promise.allSettled(clients.map(item => item.client.close()))
    await app.close()
    await upstream.close()
    await db.query('DROP SCHEMA ' + schema + ' CASCADE')
    await db.end()
    await rm(dir, { recursive: true, force: true })
  })

  await t.test('admin creates groups, encrypted upstreams and per-agent credentials', async () => {
    assert.equal((await fetch(app.origin)).status, 200)
    assert.equal((await fetch(app.origin + '/app.js')).status, 200)
    assert.equal((await fetch(app.origin + '/healthz')).status, 200)
    await api('/workspaces', { status: 401 })
    await api('/session', { method: 'POST', data: { token }, headers: { Origin: 'https://other.example' }, status: 403 })
    await api('/session', { method: 'POST', data: { token } })
    for (const id of ['engineering', 'sales']) {
      await api('/workspaces', { method: 'POST', data: { id, label: id }, status: 201 })
      await api('/workspaces/' + id + '/groups', { method: 'POST', data: { id: 'main', label: 'Main' }, status: 201 })
    }
    await api('/workspaces/engineering/groups', { method: 'POST', data: { id: 'research', label: 'Research' }, status: 201 })
    const root = engineering
    const servers = [
      { id: 'remote', transport: 'http', url: upstream.origin + '/mcp', headers: { Authorization: 'Bearer ' + upstreamToken } },
      { id: 'legacy', transport: 'sse', url: upstream.origin + '/events', headers: { Authorization: 'Bearer ' + upstreamToken } },
      { id: 'node', transport: 'stdio', command: 'local' },
      { id: 'offline', transport: 'http', url: upstream.origin + '/denied' },
    ]
    for (const server of servers) {
      await api(root + '/upstreams', { method: 'POST', data: { ...server, label: server.id }, status: 201 })
    }
    await api('/workspaces/engineering/upstreams', { method: 'POST', data: { ...servers[0], label: 'Shared remote' }, status: 201 })
    const shared = await api('/workspaces/engineering')
    assert.deepEqual(shared.groups.map(item => item.id), ['main', 'research'])
    assert.deepEqual(shared.upstreams.map(item => item.id), ['remote'])
    assert.ok(!JSON.stringify(shared).includes(upstreamToken))
    const data = await api(root)
    assert.ok(!JSON.stringify(data).includes(upstreamToken))
    assert.equal('profiles' in data, false)
    assert.deepEqual(data.upstreams.find(item => item.id === 'remote').headerNames, ['Authorization'])
    const { rows } = await db.query('SELECT settings FROM ' + schema + '.upstreams')
    assert.ok(!JSON.stringify(rows).includes(upstreamToken))
    for (const id of ['legacy', 'remote', 'node']) {
      const probe = await api(root + '/upstreams/' + id + '/test', { method: 'POST' })
      assert.equal(probe.server.name, 'switchboard-test-upstream')
    }
    await api(root + '/upstreams/offline/test', { method: 'POST', status: 502 })
    await api(root + '/profiles', { method: 'POST', data: { id: 'coding', label: 'coding', upstreams: [] }, status: 404 })
    await api(root + '/agents', { method: 'POST', data: { id: 'strict', label: 'strict', active: 'coding', allowed: ['coding'] }, status: 400 })
  })

  const email = 'admin@example.org'
  const password = randomBytes(24).toString('base64url')
  const newPassword = randomBytes(24).toString('base64url')
  await t.test('sets up, authenticates and rotates a dashboard password while preserving token recovery', async () => {
    const guest = adminApi(app.origin, token)
    const recovery = adminApi(app.origin, token)
    const credentials = { email, password, token }
    assert.deepEqual(await guest('/session'), { authenticated: false, passwordEnabled: false })
    await guest('/admin-login', { method: 'PUT', data: credentials, status: 401 })
    await recovery('/session', { method: 'POST', data: { token } })
    assert.deepEqual(await recovery('/admin-login'), { email: null })
    await recovery('/admin-login', { method: 'PUT', data: credentials, headers: { Origin: 'https://other.example' }, status: 403 })
    await recovery('/admin-login', { method: 'PUT', data: { ...credentials, token: 'incorrect' }, status: 403 })
    await recovery('/admin-login', { method: 'PUT', data: { ...credentials, password: 'short' }, status: 400 })
    await recovery('/admin-login', { method: 'PUT', data: { ...credentials, email: ' ADMIN@EXAMPLE.ORG ' } })
    assert.deepEqual(await guest('/session'), { authenticated: false, passwordEnabled: true })
    await guest('/admin-login', { status: 401 })
    assert.deepEqual(await recovery('/admin-login'), { email })
    const { rows: [stored] } = await db.query('SELECT email,salt,verifier FROM ' + schema + '.dashboard_admin')
    assert.equal(stored.email, email)
    assert.equal(stored.salt.length, 16)
    assert.equal(stored.verifier.length, 32)
    assert.ok(!stored.verifier.equals(Buffer.from(password)))

    const original = adminApi(app.origin, token)
    const wrongEmail = await original('/session', { method: 'POST', data: { email: 'other@example.org', password }, status: 401 })
    const wrongPassword = await original('/session', { method: 'POST', data: { email, password: 'incorrect' }, status: 401 })
    assert.deepEqual(wrongEmail, wrongPassword)
    await original('/session', { method: 'POST', data: { email: email.toUpperCase(), password } })
    assert.deepEqual(await original('/session'), { authenticated: true, passwordEnabled: true })
    await original('/workspaces')
    await recovery('/admin-login', { method: 'PUT', data: { ...credentials, password: newPassword } })
    await original('/workspaces', { status: 401 })
    await original('/session', { method: 'POST', data: { email, password }, status: 401 })
    await original('/session', { method: 'POST', data: { email, password: newPassword } })
    await original('/session', { method: 'DELETE' })
    await original('/workspaces', { status: 401 })
    for (let attempt = 0; attempt < 6; attempt++) {
      await guest('/session', { method: 'POST', data: { email, password: 'incorrect' }, status: 401 })
    }
    await guest('/session', { method: 'POST', data: { email, password: newPassword }, status: 429 })
    await guest('/session', { method: 'POST', data: { token } })
    await guest('/workspaces')
    await api('/workspaces')
  })

  const { key, peerKey, siblingKey, outsiderKey } = await (async () => {
    const addAgent = async (path, id) => {
      const agent = await api(path + '/agents', { method: 'POST', data: { id, label: id }, status: 201 })
      assert.match(agent.token, /^sb_[A-Za-z0-9_-]{43}$/)
      return agent.token
    }
    return {
      key: await addAgent(engineering, 'builder'),
      peerKey: await addAgent(engineering, 'reviewer'),
      siblingKey: await addAgent(groupUrl('engineering', 'research'), 'reviewer'),
      outsiderKey: await addAgent(sales, 'sales-agent'),
    }
  })()

  let streamReady
  const streamOpen = new Promise(resolve => { streamReady = resolve })
  const agent = await connect(app.origin, key, streamReady)
  let peerStreamReady
  const peerStreamOpen = new Promise(resolve => { peerStreamReady = resolve })
  const peer = await connect(app.origin, peerKey, peerStreamReady)
  let siblingStreamReady
  const siblingStreamOpen = new Promise(resolve => { siblingStreamReady = resolve })
  const sibling = await connect(app.origin, siblingKey, siblingStreamReady)
  const outsider = await connect(app.origin, outsiderKey)
  clients.push(agent, peer, sibling, outsider)
  await Promise.all([streamOpen, peerStreamOpen, siblingStreamOpen])

  await t.test('forwards upstream tools, progress, prompts, resources and subscriptions safely', async () => {
    const { tools } = await agent.client.listTools()
    const instructions = agent.client.getInstructions()
    assert.match(instructions, /call switchboard_drive_transfer_guide first/)
    assert.match(instructions, /switch with switchboard_switch_group or _workspace/)
    assert.doesNotMatch(instructions, /profile/i)
    assert.ok(!tools.some(item => item.name.includes('profile')))
    assert.match(instructions, /Instructions from upstream remote \(its tools are named remote__<tool>\):\nFixture upstream: call echo with a value\./)
    assert.match(instructions, /^Upload files without pasting their contents: call create_drive_file .* with return_upload_url true/)
    assert.ok(tools.some(item => item.name === 'switchboard_drive_transfer_guide'))
    const guide = await tool(agent.client, 'switchboard_drive_transfer_guide')
    assert.match(guide.instructions, /export Google Docs as DOCX and Google Sheets as XLSX/)
    assert.match(guide.instructions, /base64_content, base64_sha256/)
    assert.ok(tools.every(item => /^[A-Za-z0-9_-]{1,48}$/.test(item.name)), JSON.stringify(tools.map(item => item.name)))
    assert.ok(tools.some(item => item.name === 'remote__echo'))
    assert.ok(tools.some(item => item.name === 'legacy__echo'))
    assert.ok(tools.some(item => item.name === 'node__echo'))
    assert.ok(!tools.some(item => item.name.startsWith('offline__')))
    assert.ok(tools.some(item => item.name === 'remote__fail'))
    const long = tools.find(item => item.name.startsWith('remote___'))
    assert.ok(long)
    const called = await agent.client.callTool({ name: long.name })
    assert.match(called.content[0].text, /^_long-name\//)
    const uri = 'switchboard-upstream://remote/file:///fixture/note'
    assert.ok((await agent.client.listResources()).resources.some(item => item.uri === uri))
    assert.ok((await agent.client.listResourceTemplates()).resourceTemplates.some(item =>
      item.uriTemplate === 'switchboard-upstream://remote/file:///fixture/{name}'))
    assert.equal((await agent.client.readResource({ uri })).contents[0].text, 'Read file:///fixture/note')
    assert.equal((await agent.client.getPrompt({ name: 'legacy__fixture-prompt' })).messages[0].content.text, 'Fixture prompt')
    assert.ok((await agent.client.listPrompts()).prompts.some(item => item.name === 'node__fixture-prompt'))
    await agent.client.subscribeResource({ uri })
    const updated = notification(agent.client, ResourceUpdatedNotificationSchema, params => params.uri === uri)
    const progress = []
    const echo = await agent.client.callTool({ name: 'remote__echo', arguments: { value: 'one' } }, CallToolResultSchema, {
      onprogress: event => progress.push(event.progress),
    })
    assert.deepEqual(echo.structuredContent, { value: 'one', count: 1 })
    assert.equal(echo.content[1].uri, uri)
    await updated
    assert.deepEqual(progress, [1])
    await agent.client.unsubscribeResource({ uri })
    assert.deepEqual(await tool(peer.client, 'remote__echo', { value: 'two' }), { value: 'two', count: 1 })
    const failure = await agent.client.callTool({ name: 'remote__fail' })
    assert.equal(failure.isError, true)
    assert.equal(failure.content[0].text, 'Fixture error')
    for (const id of ['legacy', 'node']) {
      assert.deepEqual(await tool(agent.client, id + '__echo', { value: id }), { value: id, count: 1 })
    }
  })

  await t.test('reconnects after a stateful upstream drops its session', async () => {
    const sessions = [...upstream.peers.values()].filter(peer => peer.transport instanceof StreamableHTTPServerTransport)
    await Promise.all(sessions.map(peer => peer.server.close()))
    const attempt = await agent.client.callTool({ name: 'remote__echo', arguments: { value: 'expired' } })
    assert.equal(attempt.isError, true)
    assert.ok((await agent.client.listTools()).tools.some(item => item.name === 'remote__echo'))
    assert.deepEqual(await tool(agent.client, 'remote__echo', { value: 'reconnected' }), { value: 'reconnected', count: 1 })
  })

  await t.test('shares workspace connections across groups and keeps group and workspace routes distinct', async () => {
    const sharedName = 'ws_remote__echo'
    assert.ok((await agent.client.listTools()).tools.some(item => item.name === sharedName))
    const siblingTools = (await sibling.client.listTools()).tools
    assert.ok(siblingTools.some(item => item.name === sharedName))
    assert.ok(!siblingTools.some(item => item.name === 'remote__echo'))
    assert.ok(!(await outsider.client.listTools()).tools.some(item => item.name === sharedName))
    assert.equal((await outsider.client.callTool({ name: sharedName, arguments: { value: 'outside' } })).isError, true)
    assert.deepEqual(await tool(sibling.client, sharedName, { value: 'shared' }), { value: 'shared', count: 1 })
    assert.deepEqual(await tool(sibling.client, 'ws.remote__echo', { value: 'legacy-dot' }), { value: 'legacy-dot', count: 2 })
    const uri = 'switchboard-upstream://ws_remote/file:///fixture/note'
    assert.equal((await sibling.client.readResource({ uri })).contents[0].text, 'Read file:///fixture/note')
    assert.equal((await sibling.client.readResource({ uri: 'switchboard-upstream://ws.remote/file:///fixture/note' })).contents[0].text, 'Read file:///fixture/note')
    assert.equal((await sibling.client.getPrompt({ name: 'ws_remote__fixture-prompt' })).messages[0].content.text, 'Fixture prompt')
    assert.equal((await sibling.client.getPrompt({ name: 'ws.remote__fixture-prompt' })).messages[0].content.text, 'Fixture prompt')
    const changed = [agent, sibling].map(peer => notification(peer.client, ToolListChangedNotificationSchema))
    const path = '/workspaces/engineering/upstreams/remote'
    const config = { label: 'Shared remote', transport: 'http', url: upstream.origin + '/mcp' }
    await api(path, { method: 'PUT', data: { ...config, enabled: false } })
    await Promise.all(changed)
    assert.equal((await sibling.client.callTool({ name: sharedName, arguments: { value: 'stale' } })).isError, true)
    assert.ok((await agent.client.listTools()).tools.some(item => item.name === 'remote__echo'))
    await api(path, { method: 'PUT', data: { ...config, enabled: true } })
    assert.ok((await sibling.client.listTools()).tools.some(item => item.name === sharedName))
  })

  await t.test('gives every agent all group connections, refreshes on edits and keeps agent identities scoped', async () => {
    const names = async client => (await client.listTools()).tools.map(item => item.name)
    const groupTools = ['remote__echo', 'legacy__echo', 'node__echo']
    for (const client of [agent.client, peer.client]) {
      const list = await names(client)
      for (const name of [...groupTools, 'ws_remote__echo']) assert.ok(list.includes(name), name)
    }
    for (const client of [sibling.client, outsider.client]) {
      assert.ok(!(await names(client)).some(name => groupTools.includes(name)))
      assert.equal((await client.callTool({ name: 'node__echo', arguments: { value: 'outside' } })).isError, true)
    }
    assert.equal((await agent.client.callTool({ name: 'switchboard_profiles', arguments: {} })).isError, true)
    const changed = [agent, peer].map(item => notification(item.client, ToolListChangedNotificationSchema))
    const path = engineering + '/upstreams/node'
    const config = { label: 'node', transport: 'stdio', command: 'local' }
    await api(path, { method: 'PUT', data: { ...config, enabled: false } })
    await Promise.all(changed)
    assert.equal((await agent.client.callTool({ name: 'node__echo', arguments: { value: 'stale' } })).isError, true)
    assert.ok(!(await names(peer.client)).includes('node__echo'))
    await api(path, { method: 'PUT', data: { ...config, enabled: true } })
    assert.ok((await names(agent.client)).includes('node__echo'))
    const stolen = await fetch(app.origin + '/mcp', {
      headers: { Authorization: 'Bearer ' + outsiderKey, 'Mcp-Session-Id': agent.transport.sessionId, Accept: 'text/event-stream' },
    })
    assert.equal(stolen.status, 404)
    const unauthorized = await fetch(app.origin + '/mcp', { headers: { Origin: 'https://elsewhere.example' } })
    assert.equal(unauthorized.status, 403)
  })

  await t.test('publishes, notifies and reads ordered retained group topics', async () => {
    const topic = '/jobs/ready'
    const created = await tool(agent.client, 'switchboard_create_topic', { topic, description: 'Work ready' })
    assert.equal(created.created, true)
    assert.equal((await tool(peer.client, 'switchboard_create_topic', { topic })).created, false)
    assert.deepEqual(await tool(outsider.client, 'switchboard_topics'), { topics: [] })
    assert.equal((await outsider.client.callTool({ name: 'switchboard_publish', arguments: { topic, payload: 'wrong group' } })).isError, true)
    await assert.rejects(outsider.client.readResource({ uri: created.uri }))
    await assert.rejects(sibling.client.readResource({ uri: created.uri }))
    const siblingTopic = await tool(sibling.client, 'switchboard_create_topic', { topic })
    assert.equal(siblingTopic.uri, 'switchboard-topic://engineering.research/jobs/ready')
    assert.equal(created.uri, 'switchboard-topic://engineering.main/jobs/ready')
    const subscribed = await tool(agent.client, 'switchboard_subscribe', { topic })
    assert.equal(subscribed.nextCursor, '0')
    const next = notification(agent.client, ResourceUpdatedNotificationSchema, params => params.uri === created.uri)
    assert.equal((await tool(peer.client, 'switchboard_publish', { topic, payload: null })).sequence, '1')
    await next
    assert.equal((await tool(agent.client, 'switchboard_subscribe', { topic })).nextCursor, '1')
    const ordered = await tool(agent.client, 'switchboard_read_topic', { topic, after: subscribed.nextCursor })
    assert.equal(ordered.messages[0].payload, null)
    assert.equal(ordered.messages[0].publisher, 'reviewer')
    await agent.client.unsubscribeResource({ uri: created.uri })
    const exotic = '\0 and ✅'
    await tool(peer.client, 'switchboard_publish', { topic, payload: exotic })
    assert.equal((await tool(agent.client, 'switchboard_read_topic', { topic, after: '1' })).messages[0].payload, exotic)
    await Promise.all(Array.from({ length: 11 }, (_, index) =>
      tool(peer.client, 'switchboard_publish', { topic, payload: { index } })))
    const retained = await tool(agent.client, 'switchboard_read_topic', { topic, after: '0', limit: 3 })
    assert.equal(retained.gap, true)
    assert.equal(retained.hasMore, true)
    assert.deepEqual(retained.messages.map(message => message.sequence), ['4', '5', '6'])
    const snapshot = await agent.client.readResource({ uri: created.uri })
    assert.equal(JSON.parse(snapshot.contents[0].text).nextCursor, '13')
  })

  await t.test('locks shared resources per group with renewal, waiting, expiry and dashboard release', async () => {
    const acquire = (client, args) => tool(client, 'switchboard_lock_acquire', { resource: 'prod/web', reason: 'deploy', ...args })
    const [first, second] = await Promise.all([acquire(agent.client, { details: { rollback: 'r1' } }), acquire(peer.client)])
    assert.equal([first, second].filter(result => result.acquired).length, 1)
    const [holder, waiter] = first.acquired ? [agent.client, peer.client] : [peer.client, agent.client]
    const held = first.acquired ? first : second
    const refused = first.acquired ? second : first
    assert.equal(held.mine, true)
    assert.equal(refused.mine, false)
    assert.equal(refused.heldBy, held.heldBy)
    assert.equal(refused.reason, 'deploy')
    assert.equal((await acquire(sibling.client)).acquired, true, 'another group has its own locks')
    const renewed = await acquire(holder, { reason: 'still deploying' })
    assert.equal(renewed.since, held.since)
    assert.deepEqual((await tool(waiter, 'switchboard_lock_release', { resource: 'prod/web' })), { released: false, resource: 'prod/web', heldBy: held.heldBy })
    assert.deepEqual((await api(engineering)).locks.map(lock => [lock.resource, lock.reason]), [['prod/web', 'still deploying']])

    const waiting = acquire(waiter, { waitSeconds: 10 })
    await delay(500)
    assert.deepEqual(await tool(holder, 'switchboard_lock_release', { resource: 'prod/web' }), { released: true, resource: 'prod/web' })
    assert.equal((await waiting).acquired, true)

    await db.query(`UPDATE ${schema}.locks SET expires_at = now() - interval '1 second' WHERE resource = 'prod/web'`)
    assert.equal((await acquire(holder)).acquired, true, 'an expired lock is free')
    assert.deepEqual(await api(engineering + '/locks/' + encodeURIComponent('prod/web'), { method: 'DELETE' }), { released: true })
    assert.deepEqual(await tool(agent.client, 'switchboard_locks'), { locks: [] })
    assert.equal((await outsider.client.callTool({ name: 'switchboard_lock_acquire', arguments: { resource: 'has space', reason: 'x' } })).isError, true)
  })

  await t.test('tracks group tasks with numbering, filters, comments and dashboard edits', async () => {
    const created = await tool(agent.client, 'switchboard_task_create', { title: 'Fix login', priority: 'high', labels: ['bug'], assignee: 'me' })
    assert.equal(created.id, 'MAIN-1')
    assert.equal(created.assignee, 'builder')
    assert.equal(created.status, 'todo')
    const second = await tool(peer.client, 'switchboard_task_create', { title: 'Write docs', parent: 1 })
    assert.equal(second.id, 'MAIN-2')
    assert.equal(second.parent, 'MAIN-1')
    assert.equal((await tool(sibling.client, 'switchboard_task_create', { title: 'Other group' })).id.endsWith('-1'), true, 'numbering is per group')
    assert.deepEqual((await tool(agent.client, 'switchboard_tasks', { assignee: 'me' })).tasks.map(task => task.id), ['MAIN-1'])
    assert.deepEqual((await tool(agent.client, 'switchboard_tasks', { label: 'bug' })).tasks.map(task => task.id), ['MAIN-1'])
    assert.deepEqual((await tool(agent.client, 'switchboard_tasks', { query: 'docs' })).tasks.map(task => task.id), ['MAIN-2'])

    const updated = await tool(peer.client, 'switchboard_task_update', { id: 'MAIN-1', status: 'in_progress', comment: 'Looking now' })
    assert.equal(updated.status, 'in_progress')
    assert.equal(updated.comments[0].body, 'Looking now')
    assert.ok(updated.comments[0].author.length > 0)
    assert.deepEqual((await tool(agent.client, 'switchboard_tasks')).tasks.map(task => task.id), ['MAIN-1', 'MAIN-2'], 'in progress first')
    await tool(agent.client, 'switchboard_task_update', { id: 1, status: 'done', assignee: null })
    assert.deepEqual((await tool(agent.client, 'switchboard_tasks')).tasks.map(task => task.id), ['MAIN-2'], 'done is hidden by default')
    assert.equal((await tool(agent.client, 'switchboard_task', { id: 'MAIN-1' })).assignee, undefined)

    const fromDashboard = await api(engineering + '/tasks', { method: 'POST', status: 201, data: { title: 'From the dashboard' } })
    assert.equal(fromDashboard.createdBy, 'dashboard')
    const edited = await api(engineering + '/tasks/' + fromDashboard.number, { method: 'PATCH', data: { status: 'in_review', comment: 'Please check' } })
    assert.equal(edited.status, 'in_review')
    assert.equal(edited.comments[0].author, 'dashboard')
    assert.equal((await api(engineering)).tasks.length, 3)
    const missing = await agent.client.callTool({ name: 'switchboard_task_update', arguments: { id: 'MAIN-99', status: 'done' } })
    assert.equal(missing.isError, true)
  })

  let deliveredToBuilder
  await t.test('delivers private prompts and threaded replies, including to offline peers', async () => {
    const send = 'switchboard_send_message'
    const reply = 'switchboard_reply_message'
    const read = 'switchboard_read_messages'
    const reject = async (client, name, args, message) => {
      const result = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, message)
    }
    const { token: offlineKey } = await api(engineering + '/agents', {
      method: 'POST', status: 201, data: { id: 'offline-agent', label: 'Offline agent' },
    })
    const roster = await tool(agent.client, 'switchboard_agents')
    assert.match(roster.agents[0].lastSeen, /^\d{4}-\d\d-\d\dT/)
    assert.equal(roster.agents[1].lastSeen, null)
    roster.agents.forEach(item => delete item.lastSeen)
    assert.deepEqual(roster, {
      workspace: 'engineering', group: 'main', agent: 'builder',
      agents: [
        { id: 'builder', label: 'builder', self: true, connected: true },
        { id: 'offline-agent', label: 'Offline agent', self: false, connected: false },
        { id: 'reviewer', label: 'reviewer', self: false, connected: true },
      ],
    })

    const inbox = await inboxUri(peer.client)
    await assert.rejects(agent.client.readResource({ uri: inbox }), /Inbox not found/)
    await assert.rejects(sibling.client.subscribeResource({ uri: inbox }), /Inbox not found/)
    await peer.client.subscribeResource({ uri: inbox })
    const updated = notification(peer.client, ResourceUpdatedNotificationSchema, params => params.uri === inbox)
    const waiting = tool(peer.client, read, { after: '0', waitSeconds: 3 })
    const input = { to: 'reviewer', content: 'Can you review the plan?', idempotencyKey: 'review-plan' }
    const writes = await Promise.all([tool(agent.client, send, input), tool(agent.client, send, input)])
    assert.deepEqual(writes.map(result => result.duplicate).sort(), [false, true])
    const [{ message }] = writes
    assert.deepEqual(writes[1].message, message)
    assert.equal(message.thread, message.id)
    assert.equal(message.sender, 'builder')
    assert.equal(message.recipient, 'reviewer')
    assert.equal(message.replyTo, null)
    assert.deepEqual((await waiting).messages, [message])
    await updated
    assert.deepEqual(JSON.parse((await peer.client.readResource({ uri: inbox })).contents[0].text).messages, [message])
    await peer.client.unsubscribeResource({ uri: inbox })
    await reject(agent.client, send, { ...input, content: 'Changed' }, /already belongs/)

    for (const client of [sibling.client, outsider.client]) {
      assert.deepEqual((await tool(client, read, { direction: 'all', after: '0' })).messages, [])
      await reject(client, reply, { replyTo: message.id, content: 'Guess', idempotencyKey: 'guess' }, /Message not found/)
      await reject(client, send, { to: 'builder', content: 'Guess', idempotencyKey: 'guess' }, /unavailable/)
    }
    const { message: response } = await tool(peer.client, reply, {
      replyTo: message.id, content: 'Yes, send me the diff when ready.', idempotencyKey: 'review-yes',
    })
    deliveredToBuilder = response
    assert.equal(response.thread, message.thread)
    assert.equal(response.replyTo, message.id)
    const first = await tool(agent.client, read, { direction: 'all', thread: message.thread, after: '0', limit: 1 })
    assert.deepEqual(first, { messages: [message], nextCursor: message.sequence, hasMore: true })
    assert.deepEqual(await tool(agent.client, read, { direction: 'all', thread: message.thread, after: first.nextCursor }),
      { messages: [response], nextCursor: response.sequence, hasMore: false })
    assert.deepEqual(await tool(agent.client, read, { after: response.sequence, waitSeconds: 1 }),
      { messages: [], nextCursor: response.sequence, hasMore: false })

    const sent = await tool(agent.client, send, {
      to: 'offline-agent', content: 'Here is the handoff.', idempotencyKey: 'handoff',
    })
    const saved = sent.message
    assert.deepEqual(sent.recipient, { id: 'offline-agent', connected: false, lastSeen: null })
    assert.match(sent.note, /^offline-agent has no open session \(last active never\)\. .* ask the user to nudge it\.$/)
    const offline = await connect(app.origin, offlineKey)
    clients.push(offline)
    // Unread messages ride on the next tool result once, until read.
    const noticed = await offline.client.callTool({ name: 'switchboard_agents', arguments: {} })
    assert.equal(noticed.content.at(-1).text,
      'Switchboard: 1 unread message (from builder: "Here is the handoff."). Read with switchboard_read_messages and reply with switchboard_reply_message.')
    assert.equal((await offline.client.callTool({ name: 'switchboard_agents', arguments: {} })).content.length, 1)
    assert.deepEqual((await tool(offline.client, read)).messages, [saved])
    const { message: again } = await tool(agent.client, send, { to: 'offline-agent', content: 'One more thing.', idempotencyKey: 'more' })
    assert.match((await offline.client.callTool({ name: 'switchboard_agents', arguments: {} })).content.at(-1).text,
      /^Switchboard: 1 unread message \(from builder: "One more thing\."\)/, 'the first message was read, so only the new one counts')
    assert.deepEqual((await tool(offline.client, read, { after: saved.sequence })).messages, [again])
    await reject(offline.client, reply, { replyTo: message.id, content: 'Guess', idempotencyKey: 'guess' }, /Message not found/)
    await api(engineering + '/agents/offline-agent', { method: 'DELETE' })
    const { token: replacementKey } = await api(engineering + '/agents', {
      method: 'POST', status: 201, data: { id: 'offline-agent', label: 'Replacement' },
    })
    const replacement = await connect(app.origin, replacementKey)
    clients.push(replacement)
    assert.deepEqual((await tool(replacement.client, read)).messages, [])
    await reject(agent.client, reply, { replyTo: saved.id, content: 'Follow-up', idempotencyKey: 'follow-up' }, /unavailable/)
  })

  await t.test('addresses named sessions of one agent key separately', async () => {
    const read = 'switchboard_read_messages'
    const status = 'switchboard_set_status'
    // A separate agent keeps builder's inbox unchanged for later subtests.
    const { token: workerKey } = await api(engineering + '/agents', { method: 'POST', status: 201, data: { id: 'worker', label: 'worker' } })
    const a = await connect(app.origin, workerKey)
    const b = await connect(app.origin, workerKey)
    clients.push(a, b)
    const task = 'Deploying the suite'
    assert.deepEqual(await tool(a.client, status, { name: 'deploy', task }), { address: 'worker/deploy', task })
    const taken = await b.client.callTool({ name: status, arguments: { name: 'deploy', task: 'Mine now' } })
    assert.equal(taken.isError, true)
    assert.equal(taken.content[0].text, 'That session name is in use by another live session of this agent.')
    assert.equal((await b.client.callTool({ name: status, arguments: { name: 'Bad Name', task } })).isError, true)
    const sessionsSeenBy = async client => {
      const worker = (await tool(client, 'switchboard_agents')).agents.find(item => item.id === 'worker')
      worker.sessions.forEach(item => { assert.match(item.lastSeen, /^\d{4}-\d\d-\d\dT/); delete item.lastSeen })
      return worker.sessions
    }
    assert.deepEqual(await sessionsSeenBy(a.client), [{ name: 'deploy', task, connected: true, self: true }])
    assert.deepEqual(await sessionsSeenBy(b.client), [{ name: 'deploy', task, connected: true }])

    const input = { to: 'worker/deploy', content: 'Ready to deploy?', idempotencyKey: 'to-deploy' }
    const sent = await tool(peer.client, 'switchboard_send_message', input)
    const { message } = sent
    assert.equal(sent.recipient.id, 'worker/deploy')
    assert.equal(sent.recipient.connected, true)
    assert.equal(sent.note, undefined)
    assert.equal(message.recipient, 'worker/deploy')
    assert.equal(message.sender, 'reviewer')
    assert.equal((await tool(peer.client, 'switchboard_send_message', input)).duplicate, true)
    assert.match((await a.client.callTool({ name: 'switchboard_agents', arguments: {} })).content.at(-1).text,
      /^Switchboard: 1 unread message \(from reviewer: "Ready to deploy\?"\)/)
    assert.equal((await b.client.callTool({ name: 'switchboard_agents', arguments: {} })).content.length, 1)
    assert.deepEqual((await tool(b.client, read)).messages, [])
    assert.deepEqual((await tool(b.client, read, { everySession: true })).messages, [message])
    assert.deepEqual((await tool(a.client, read)).messages, [message])

    const { message: answer } = await tool(a.client, 'switchboard_reply_message', { replyTo: message.id, content: 'Yes.', idempotencyKey: 'yes' })
    assert.equal(answer.sender, 'worker/deploy')
    assert.equal(answer.recipient, 'reviewer')
    assert.deepEqual((await tool(peer.client, read, { after: message.sequence })).messages, [answer])
    const back = await tool(peer.client, 'switchboard_reply_message', { replyTo: answer.id, content: 'Go.', idempotencyKey: 'go' })
    assert.equal(back.message.recipient, 'worker/deploy')
    assert.equal(back.recipient.id, 'worker/deploy')
    assert.deepEqual((await tool(a.client, read, { after: answer.sequence })).messages, [back.message])
    assert.deepEqual((await tool(b.client, read)).messages, [])

    // Messages to the plain agent reach every session, as before.
    const { message: plain } = await tool(peer.client, 'switchboard_send_message', { to: 'worker', content: 'All hands.', idempotencyKey: 'all-hands' })
    assert.deepEqual((await tool(a.client, read, { after: back.message.sequence })).messages, [plain])
    assert.deepEqual((await tool(b.client, read)).messages, [plain])

    // A restarted session takes its name back once the old holder is gone, and finds what was sent meanwhile.
    await a.transport.terminateSession()
    const later = await tool(peer.client, 'switchboard_send_message', { to: 'worker/deploy', content: 'Still there?', idempotencyKey: 'still' })
    assert.equal(later.recipient.connected, false)
    assert.match(later.note, /^worker\/deploy has no open session \(last active \d{4}-.*\)\. /)
    const c = await connect(app.origin, workerKey)
    clients.push(c)
    const claimed = await c.client.callTool({ name: status, arguments: { name: 'deploy', task: 'Resuming' } })
    assert.match(claimed.content.at(-1).text, /^Switchboard: 1 unread message \(from reviewer: "Still there\?"\)/)
    assert.deepEqual((await tool(c.client, read, { after: plain.sequence })).messages, [later.message])

    const ghost = await tool(peer.client, 'switchboard_send_message', { to: 'worker/ghost', content: 'Hello?', idempotencyKey: 'ghost' })
    assert.deepEqual(ghost.recipient, { id: 'worker/ghost', connected: false, lastSeen: null })
    assert.match(ghost.note, /^worker\/ghost has no open session \(last active never\)\. /)
  })

  await t.test('moves an agent between granted groups and switches workspaces directly without approval', async () => {
    const source = engineering + '/agents/mover'
    const access = source + '/group-access/research'
    const createAgent = path => api(path + '/agents', { method: 'POST', status: 201, data: { id: 'mover', label: 'Mover' } })
    const { token: moverKey } = await createAgent(engineering)
    const open = async (onStream) => {
      const connection = await connect(app.origin, moverKey, onStream)
      clients.push(connection)
      return connection
    }
    const stale = async sessionId => {
      const response = await fetch(app.origin + '/mcp', {
        headers: { Authorization: 'Bearer ' + moverKey, 'Mcp-Session-Id': sessionId, Accept: 'text/event-stream' },
      })
      assert.equal(response.status, 404)
      assert.match((await response.json()).error.message, /Initialize a new session/)
    }
    const fails = async (client, name, args, message) => {
      const result = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, message)
    }

    const original = await open()
    const parallel = await open()
    const originalSession = original.transport.sessionId
    assert.deepEqual((await tool(original.client, 'switchboard_groups')).groups.map(group => group.id), ['main'])
    await fails(original.client, 'switchboard_switch_group', { group: 'research' }, /unavailable/)
    assert.deepEqual((await api(source + '/group-access')).groups, [{ id: 'research', label: 'Research', granted: false }])
    await api(access, { method: 'PUT' })
    assert.deepEqual((await api(source + '/group-access')).groups, [{ id: 'research', label: 'Research', granted: true }])
    await api(access, { method: 'DELETE' })
    assert.equal((await api(source + '/group-access')).groups[0].granted, false)
    await fails(original.client, 'switchboard_switch_group', { group: 'research' }, /unavailable/)
    await api(access, { method: 'PUT' })

    const discovered = await tool(original.client, 'switchboard_workspaces')
    assert.equal(discovered.workspace, 'engineering')
    assert.equal(discovered.group, 'main')
    assert.deepEqual(discovered.workspaces.map(w => ({ id: w.id, groups: w.groups.map(g => g.id) })), [
      { id: 'engineering', groups: ['main', 'research'] },
      { id: 'sales', groups: ['main'] },
    ])

    assert.deepEqual((await tool(original.client, 'switchboard_groups')).groups.map(group => group.id), ['main', 'research'])
    const topic = '/moves/source'
    const { uri } = await tool(original.client, 'switchboard_subscribe', {
      topic: (await tool(original.client, 'switchboard_create_topic', { topic })).topic.name,
    })
    const oldInbox = await inboxUri(original.client)
    const { message: priorMessage } = await tool(agent.client, 'switchboard_send_message', {
      to: 'mover', content: 'Before your move.', idempotencyKey: 'before-move',
    })
    assert.equal((await tool(original.client, 'switchboard_switch_group', { group: 'research' })).reconnect, true)
    await Promise.all([stale(originalSession), stale(parallel.transport.sessionId)])

    const moved = await open()
    assert.deepEqual(await tool(moved.client, 'switchboard_groups'), {
      workspace: 'engineering', group: 'research', groups: [{ id: 'main', label: 'Main' }, { id: 'research', label: 'Research' }],
    })
    await assert.rejects(moved.client.readResource({ uri }))
    await assert.rejects(moved.client.readResource({ uri: oldInbox }), /Inbox not found/)
    assert.deepEqual((await tool(moved.client, 'switchboard_read_messages')).messages, [])
    assert.ok(!(await tool(moved.client, 'switchboard_topics')).topics.some(row => row.name === topic))
    const movedTools = (await moved.client.listTools()).tools
    assert.ok(movedTools.some(item => item.name === 'ws_remote__echo'))
    assert.ok(!movedTools.some(item => item.name === 'node__echo'))
    assert.equal((await tool(moved.client, 'switchboard_switch_group', { group: 'main' })).reconnect, true)
    let returnedReady
    const returnedStream = new Promise(resolve => { returnedReady = resolve })
    const returned = await open(returnedReady)
    await returnedStream
    const parallelReturned = await open()
    await stale(originalSession)
    assert.equal((await tool(returned.client, 'switchboard_groups')).group, 'main')
    assert.ok((await returned.client.listTools()).tools.some(item => item.name === 'node__echo'))
    assert.equal((await tool(returned.client, 'switchboard_switch_group', { group: 'main' })).reconnect, false)
    assert.deepEqual((await tool(returned.client, 'switchboard_read_messages')).messages, [priorMessage])

    await fails(returned.client, 'switchboard_switch_workspace', { workspace: 'unknown' }, /Workspace not found/)
    await fails(returned.client, 'switchboard_switch_workspace', { workspace: 'sales', group: 'missing' }, /Group not found/)
    await fails(returned.client, 'switchboard_switch_workspace', { workspace: 'engineering', profile: 'old' }, /Invalid arguments/)

    await api('/workspaces/sales/groups', { method: 'POST', data: { id: 'another', label: 'Another' }, status: 201 })
    await fails(returned.client, 'switchboard_switch_workspace', { workspace: 'Sales' }, /multiple groups/)
    await api('/workspaces/sales/groups/another', { method: 'DELETE' })

    await api('/workspaces', { method: 'POST', data: { id: 'other-sales', label: 'Sales' }, status: 201 })
    await fails(returned.client, 'switchboard_switch_workspace', { workspace: 'Sales' }, /Multiple workspaces/)
    await api('/workspaces/other-sales', { method: 'DELETE' })

    const collision = await createAgent(sales)
    await fails(returned.client, 'switchboard_switch_workspace', { workspace: 'Sales' }, /already has an agent/)
    const existing = await connect(app.origin, collision.token)
    clients.push(existing)
    assert.equal((await tool(existing.client, 'switchboard_groups')).workspace, 'sales')
    await api(sales + '/agents/mover', { method: 'DELETE' })

    const returnedInbox = await inboxUri(returned.client)
    const toolsChanged = notification(returned.client, ToolListChangedNotificationSchema)
    const switched = await tool(returned.client, 'switchboard_switch_workspace', { workspace: 'Sales' })
    assert.deepEqual(switched, { workspace: 'sales', group: 'main', moved: true })
    await toolsChanged
    await stale(parallelReturned.transport.sessionId)

    // The calling session continues immediately in the destination workspace without reconnecting.
    assert.deepEqual(await tool(returned.client, 'switchboard_groups'), {
      workspace: 'sales', group: 'main', groups: [{ id: 'main', label: 'Main' }],
    })
    assert.ok(!(await returned.client.listTools()).tools.some(item => item.name === 'ws_remote__echo'))
    assert.deepEqual((await tool(returned.client, 'switchboard_list_tools')).tools, [])
    await fails(returned.client, 'switchboard_call_tool', { name: 'ws_remote__echo', arguments: { value: 'blocked' } }, /unavailable/)
    assert.deepEqual(await tool(returned.client, 'switchboard_topics'), { topics: [] })
    assert.deepEqual((await tool(returned.client, 'switchboard_read_messages')).messages, [])
    await assert.rejects(returned.client.readResource({ uri }))
    await assert.rejects(returned.client.readResource({ uri: returnedInbox }), /Inbox not found/)
    await api(source + '/group-access', { status: 404 })
    const { rows } = await db.query('SELECT 1 FROM ' + schema + '.agent_group_access')
    assert.deepEqual(rows, [])

    // Switching to the current workspace and group is a no-op.
    assert.deepEqual(await tool(returned.client, 'switchboard_switch_workspace', { workspace: 'sales' }), {
      workspace: 'sales', group: 'main', moved: false,
    })

    // Switch back to engineering (multi-group workspace by group label) and back to sales in the same session.
    const backChanged = notification(returned.client, ToolListChangedNotificationSchema)
    assert.deepEqual(await tool(returned.client, 'switchboard_switch_workspace', { workspace: 'engineering', group: 'Research' }), {
      workspace: 'engineering', group: 'research', moved: true,
    })
    await backChanged
    assert.ok((await returned.client.listTools()).tools.some(item => item.name === 'ws_remote__echo'))
    const bridgedList = await tool(returned.client, 'switchboard_list_tools', { query: 'echo', includeSchemas: true })
    assert.equal(bridgedList.workspace, 'engineering')
    assert.equal(bridgedList.group, 'research')
    assert.equal(bridgedList.tools.length, 1)
    assert.equal(bridgedList.tools[0].name, 'ws_remote__echo')
    assert.ok(bridgedList.tools[0].inputSchema)
    assert.equal(bridgedList.instructions.ws_remote, 'Fixture upstream: call echo with a value.')
    assert.deepEqual(await tool(returned.client, 'switchboard_call_tool', {
      name: 'ws_remote__echo', arguments: { value: 'via-bridge' },
    }), { value: 'via-bridge', count: 1 })

    await tool(returned.client, 'switchboard_switch_workspace', { workspace: 'sales' })
    const reconnectedMover = await open()
    assert.deepEqual(await tool(reconnectedMover.client, 'switchboard_groups'), {
      workspace: 'sales', group: 'main', groups: [{ id: 'main', label: 'Main' }],
    })
  })

  await t.test('rotates keys and recovers connections, topics, and direct messages after restart', async () => {
    const rotated = await api(engineering + '/agents/builder/rotate', { method: 'POST' })
    const oldKey = await fetch(app.origin + '/mcp', {
      headers: { Authorization: 'Bearer ' + key, Accept: 'text/event-stream' },
    })
    assert.equal(oldKey.status, 401)
    await assert.rejects(connect(app.origin, key), /agent bearer credential is required/)
    const oldSession = await fetch(app.origin + '/mcp', {
      headers: { Authorization: 'Bearer ' + rotated.token, 'Mcp-Session-Id': agent.transport.sessionId, Accept: 'text/event-stream' },
    })
    assert.equal(oldSession.status, 404)
    await Promise.allSettled(clients.map(item => item.client.close()))
    await app.close()
    app = await boot()
    api = adminApi(app.origin, token)
    await api('/session', { method: 'POST', data: { token } })
    const passwordSession = adminApi(app.origin, token)
    await passwordSession('/session', { method: 'POST', data: { email, password: newPassword } })
    assert.deepEqual(await passwordSession('/admin-login'), { email })
    const reconnected = await connect(app.origin, rotated.token)
    clients.push(reconnected)
    assert.ok((await reconnected.client.listTools()).tools.some(item => item.name === 'remote__echo'))
    const messages = await tool(reconnected.client, 'switchboard_read_topic', { topic: '/jobs/ready', after: '11' })
    assert.deepEqual(messages.messages.map(message => message.sequence), ['12', '13'])
    assert.ok(deliveredToBuilder)
    assert.deepEqual((await tool(reconnected.client, 'switchboard_read_messages')).messages, [deliveredToBuilder])
    await api('/workspaces/engineering', { method: 'DELETE' })
    assert.deepEqual((await db.query('SELECT 1 FROM ' + schema + '.agent_messages')).rows, [])
    assert.deepEqual((await api('/workspaces')).workspaces.map(item => item.id), ['sales'])
    await assert.rejects(connect(app.origin, rotated.token), /agent bearer credential is required/)
  })
})

test('upgrades old groups in place and preserves credentials and topic URIs', { timeout: 15000 }, async t => {
  assert.ok(database, 'Set TEST_DATABASE_URL for migration verification.')
  const db = new pg.Pool({ connectionString: database })
  const schema = 'test_legacy_' + randomBytes(8).toString('hex')
  await db.query('CREATE SCHEMA ' + schema)
  const connection = new URL(database)
  connection.searchParams.set('options', '-c search_path=' + schema)
  const encryptionKey = randomBytes(32)
  const adminToken = randomBytes(32).toString('hex')
  const upstreamToken = randomBytes(32).toString('hex')
  const key = agentKey()
  delete process.env.STDIO_CONFIG
  Object.assign(process.env, {
    DATABASE_URL: connection.href, ADMIN_TOKEN: adminToken, ENCRYPTION_KEY: encryptionKey.toString('hex'),
    PUBLIC_URL: 'http://127.0.0.1', MAX_SESSIONS: '2',
  })
  const fixture = await remoteFixture(upstreamToken)
  const seed = new Store(settings())
  let app
  let client
  t.after(async () => {
    delete process.env.MAX_SESSIONS
    await client?.close()
    await app?.close()
    await seed.pool.end()
    await fixture.close()
    await db.query('DROP SCHEMA ' + schema + ' CASCADE')
    await db.end()
  })
  await seed.migrate()
  // Reproduce the schema before workspaces and agent moves, when agents used profiles.
  await seed.pool.query(`
    DROP TABLE workspace_moves, agent_group_access, agent_sessions;
    ALTER TABLE agents DROP COLUMN uid, DROP COLUMN membership;
    CREATE TABLE profiles (group_id text REFERENCES groups(id) ON DELETE CASCADE, id text, label text NOT NULL,
      upstreams text[] NOT NULL, PRIMARY KEY (group_id, id));
    ALTER TABLE agents ADD COLUMN active text NOT NULL, ADD COLUMN allowed text[] NOT NULL CHECK (active = ANY(allowed)),
      ADD FOREIGN KEY (group_id, active) REFERENCES profiles(group_id, id) DEFERRABLE INITIALLY DEFERRED;
    ALTER TABLE groups DROP COLUMN workspace_id, DROP COLUMN slug;
    DROP TABLE workspace_upstreams, workspaces;
    INSERT INTO groups(id,label) VALUES ('old-team','Historical team');
    INSERT INTO profiles(group_id,id,label,upstreams) VALUES ('old-team','old','Old',ARRAY['host','dead']);
    INSERT INTO topics(group_id,name,description,sequence) VALUES ('old-team','/existing/topic','Existing',1);
    INSERT INTO messages(group_id,topic,sequence,publisher,payload)
      VALUES ('old-team','/existing/topic',1,'legacy','{"kept":true}');
  `)
  await seed.pool.query(`INSERT INTO agents(group_id,id,label,token_hash,active,allowed)
    VALUES ('old-team','legacy','Legacy',$1,'old',ARRAY['old'])`, [digest(key)])
  const upstreamSettings = seal({ url: fixture.origin + '/mcp', headers: { Authorization: 'Bearer ' + upstreamToken } },
    encryptionKey, 'upstream:old-team/host')
  await seed.pool.query(`INSERT INTO upstreams(group_id,id,label,transport,enabled,settings)
    VALUES ('old-team','host','Original host','http',true,$1)`, [upstreamSettings])
  // An upstream nothing listens on, to check that agents are told why it is missing.
  await seed.pool.query(`INSERT INTO upstreams(group_id,id,label,transport,enabled,settings)
    VALUES ('old-team','dead','Dead host','http',true,$1)`, [seal({ url: 'http://127.0.0.1:9/mcp' }, encryptionKey, 'upstream:old-team/dead')])

  app = await boot()
  const api = adminApi(app.origin, adminToken)
  await api('/session', { method: 'POST', data: { token: adminToken } })
  const workspace = await api('/workspaces/old-team')
  assert.equal(workspace.label, 'Historical team')
  assert.deepEqual(workspace.groups, [{ id: 'old-team', label: 'Default' }])
  assert.deepEqual(workspace.upstreams, [])
  const profileColumns = async () => (await db.query(`
    SELECT table_name, column_name FROM information_schema.columns WHERE table_schema=$1
      AND (table_name='profiles' OR (table_name IN ('agents','agent_group_access') AND column_name IN ('active','allowed')))`, [schema])).rows
  assert.deepEqual(await profileColumns(), [])
  assert.equal('profiles' in await api('/workspaces/old-team/groups/old-team'), false)

  const connectionAfterUpgrade = await connect(app.origin, key)
  client = connectionAfterUpgrade.client
  assert.deepEqual(await tool(client, 'switchboard_groups'), {
    workspace: 'old-team', group: 'old-team', groups: [{ id: 'old-team', label: 'Default' }],
  })
  assert.deepEqual(await tool(client, 'host__echo', { value: 'saved' }), { value: 'saved', count: 1 })
  const listed = await tool(client, 'switchboard_list_tools')
  assert.match(listed.unavailable.dead, /^dead is offline: Unable to connect to the upstream MCP: fetch failed\. Tell the user to check it: http:\/\/127\.0\.0\.1:\d+\/ > workspace "Historical team" > group "Default" > Group MCPs > "Dead host" > Test\.$/)
  assert.match(client.getInstructions(), /\n- dead: account unknown \(offline\)\n- host: fixture@example\.com\n/)
  assert.match(client.getInstructions(), /\ndead is offline: Unable to connect/)
  await assert.rejects(tool(client, 'dead__echo'), /dead is offline: Unable to connect to the upstream MCP: fetch failed\. Tell the user to check it/)
  assert.deepEqual(listed.connections.map(({ id, account, status }) => ({ id, account, status })), [
    { id: 'dead', account: null, status: 'offline' }, { id: 'host', account: 'fixture@example.com', status: 'connected' }])
  const topic = await client.readResource({ uri: 'switchboard-topic://old-team/existing/topic' })
  assert.deepEqual(JSON.parse(topic.contents[0].text).messages[0].payload, { kept: true })
  // A database from after agent moves but before profiles were removed also upgrades.
  await seed.pool.query(`
    CREATE TABLE profiles (group_id text REFERENCES groups(id) ON DELETE CASCADE, id text, label text NOT NULL,
      upstreams text[] NOT NULL, PRIMARY KEY (group_id, id));
    ALTER TABLE agent_group_access ADD COLUMN active text, ADD COLUMN allowed text[] CHECK (active = ANY(allowed)),
      ADD FOREIGN KEY (group_id, active) REFERENCES profiles(group_id, id) DEFERRABLE INITIALLY DEFERRED;
  `)
  await seed.migrate()
  assert.deepEqual(await profileColumns(), [])
  // Migrating again changes nothing.
  await seed.migrate()
  assert.deepEqual(await profileColumns(), [])
  assert.deepEqual((await api('/workspaces/old-team')).groups, workspace.groups)
  assert.deepEqual(await tool(client, 'host__echo', { value: 'migrated' }), { value: 'migrated', count: 2 })

  // At MAX_SESSIONS, a session its client abandoned without DELETE is evicted; live sessions are kept.
  const mcp = (headers, body) => fetch(app.origin + '/mcp', { method: 'POST', body: JSON.stringify(body), headers: {
    Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers,
  } })
  const abandoned = await mcp({}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'abandoned', version: '1' },
  } })
  const abandonedId = abandoned.headers.get('mcp-session-id')
  await abandoned.text()
  assert.ok(abandonedId)
  await client.close()
  await delay(100)
  client = (await connect(app.origin, key)).client
  const second = await connect(app.origin, key)
  assert.deepEqual(await tool(second.client, 'host__echo', { value: 'evicted' }), { value: 'evicted', count: 1 })
  const stale = await mcp({ 'Mcp-Session-Id': abandonedId, 'Mcp-Protocol-Version': '2025-06-18' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(stale.status, 404)
  await assert.rejects(connect(app.origin, key), /capacity/)
  await second.client.close()
})

test('installs a cold catalog OAuth connector, verifies PKCE and state, and refreshes encrypted credentials', { timeout: 45000 }, async t => {
  assert.ok(database)
  const db = new pg.Pool({ connectionString: database })
  const schema = 'test_oauth_' + randomBytes(8).toString('hex')
  await db.query('CREATE SCHEMA ' + schema)
  const connection = new URL(database)
  connection.searchParams.set('options', '-c search_path=' + schema)
  const adminToken = randomBytes(32).toString('hex')
  const access = randomBytes(32).toString('hex')
  const fixture = await remoteFixture(access)
  const resource = 'https://mcp.example.net/mcp'
  const issuer = 'https://auth.example.net'
  const authServer = { issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
    registration_endpoint: issuer + '/register', response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'] }
  let challenge
  let grants = 0
  let refreshes = 0
  let registrations = 0
  let initialProbe = true
  const network = async (input, init) => {
    const url = new URL(input)
    if (url.origin === new URL(resource).origin) {
      if (url.pathname.includes('oauth-protected-resource')) return Response.json({ resource, authorization_servers: [issuer], scopes_supported: ['data.read', 'data.write'] })
      assert.equal(url.href, resource)
      const token = new Headers(init?.headers).get('Authorization')
      if (token === 'Bearer ' + access) return fetch(fixture.origin + '/mcp', init)
      if (initialProbe) {
        initialProbe = false
        await delay(17_000, undefined, { signal: init?.signal })
      }
      return new Response(null, { status: 401, headers: {
        'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example.net/.well-known/oauth-protected-resource/mcp", scope="data.read data.write"',
      } })
    }
    assert.equal(url.origin, issuer)
    if (url.pathname.includes('.well-known/')) return Response.json(authServer)
    if (url.pathname === '/register') {
      registrations++
      const metadata = JSON.parse(init.body)
      assert.match(metadata.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/)
      return Response.json({ ...metadata, client_id: 'fixture-client' }, { status: 201 })
    }
    assert.equal(url.pathname, '/token')
    const params = new URLSearchParams(init.body)
    if (params.get('grant_type') === 'refresh_token') {
      assert.equal(params.get('refresh_token'), 'fixture-refresh-secret')
      refreshes++
      return Response.json({ access_token: access, token_type: 'Bearer', expires_in: 3600 })
    }
    grants++
    assert.equal(params.get('code'), 'fixture-code')
    assert.equal(createHash('sha256').update(params.get('code_verifier')).digest('base64url'), challenge)
    // An unsigned ID token naming the account; Switchboard only reads it for display.
    const idToken = ['{"alg":"none"}', '{"email":"person@example.net"}'].map(part => Buffer.from(part).toString('base64url')).join('.') + '.sig'
    return Response.json({ access_token: access, token_type: 'Bearer', expires_in: 2, refresh_token: 'fixture-refresh-secret', id_token: idToken })
  }

  delete process.env.OAUTH_CALLBACK_ORIGIN
  Object.assign(process.env, {
    DATABASE_URL: connection.href, ADMIN_TOKEN: adminToken, ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    PUBLIC_URL: 'http://127.0.0.1',
  })
  const entry = { id: 'test/oauth', alias: 'fixture', title: 'Fixture', description: 'OAuth test', url: resource,
    transport: 'http', auth: 'oauth', oauthScope: 'data.read', headers: [] }
  const app = await boot({ catalog: new Catalog([entry]), network })
  const clients = []
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()))
    await app.close()
    await fixture.close()
    await db.query('DROP SCHEMA ' + schema + ' CASCADE')
    await db.end()
  })
  const api = adminApi(app.origin, adminToken)
  await api('/session', { method: 'POST', data: { token: adminToken } })
  assert.equal((await api('/connectors?q=fixture')).matching, 1)
  await api('/workspaces', { method: 'POST', data: { id: 'oauth', label: 'OAuth' }, status: 201 })
  await api('/workspaces/oauth/groups', { method: 'POST', data: { id: 'team', label: 'Team' }, status: 201 })
  const workspace = '/workspaces/oauth'
  const group = workspace + '/groups/team'
  const result = await api(workspace + '/upstreams/install', {
    method: 'POST', data: { id: 'fixture', entry: entry.id, authorize: true },
  })
  const consent = new URL(result.authorizeUrl)
  assert.equal(consent.origin, issuer)
  assert.equal(consent.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(consent.searchParams.get('scope'), 'data.read')
  challenge = consent.searchParams.get('code_challenge')
  const callback = new URL(consent.searchParams.get('redirect_uri'))
  callback.searchParams.set('state', 'a'.repeat(43))
  callback.searchParams.set('code', 'fixture-code')
  const invalid = await fetch(callback, { redirect: 'manual' })
  assert.match(invalid.headers.get('location'), /#oauth=failed$/)
  assert.equal(grants, 0)
  callback.searchParams.set('state', consent.searchParams.get('state'))
  const done = await fetch(callback, { redirect: 'manual' })
  assert.match(done.headers.get('location'), /#oauth=connected$/)
  assert.equal(grants, 1)
  assert.equal(registrations, 1)
  const replay = await fetch(callback, { redirect: 'manual' })
  assert.match(replay.headers.get('location'), /#oauth=failed$/)
  assert.equal(grants, 1)
  const { rows } = await db.query('SELECT oauth FROM ' + schema + '.workspace_upstreams')
  assert.equal(rows.length, 1)
  assert.ok(!rows[0].oauth.includes(access) && !rows[0].oauth.includes('fixture-refresh-secret'))
  const listing = await api(workspace)
  assert.equal(listing.upstreams[0].oauth, true)
  assert.equal(listing.upstreams[0].account, 'person@example.net')
  assert.ok(!JSON.stringify(listing).includes(access))

  const connectAgent = async id => {
    const agent = await api(group + '/agents', {
      method: 'POST', data: { id, label: id }, status: 201,
    })
    const { client } = await connect(app.origin, agent.token)
    clients.push(client)
    return client
  }
  const agents = await Promise.all([connectAgent('one'), connectAgent('two')])
  const catalogs = await Promise.all(agents.map(client => client.listTools()))
  assert.ok(catalogs.every(list => list.tools.some(item => item.name === 'ws_fixture__echo')))
  assert.equal(refreshes, 1)
  assert.deepEqual(await tool(agents[0], 'ws_fixture__echo', { value: 'authorized' }), { value: 'authorized', count: 1 })
  assert.match(agents[0].getInstructions(), /\n- ws_fixture: person@example\.net/)
  const { connections } = await tool(agents[0], 'switchboard_list_tools')
  assert.deepEqual(connections.map(({ id, account, status }) => ({ id, account, status })),
    [{ id: 'ws_fixture', account: 'person@example.net', status: 'connected' }])
})

test('installs a local library connector with a pasted token over the internal network', { timeout: 30000 }, async t => {
  assert.ok(database)
  const db = new pg.Pool({ connectionString: database })
  const schema = 'test_local_' + randomBytes(8).toString('hex')
  await db.query('CREATE SCHEMA ' + schema)
  const connection = new URL(database)
  connection.searchParams.set('options', '-c search_path=' + schema)
  const adminToken = randomBytes(32).toString('hex')
  const secret = randomBytes(16).toString('hex')
  const fixture = await remoteFixture(secret)
  Object.assign(process.env, {
    DATABASE_URL: connection.href, ADMIN_TOKEN: adminToken, ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    PUBLIC_URL: 'http://127.0.0.1',
  })
  const entry = { id: 'test/local', alias: 'local', title: 'Local', description: 'Local test', url: fixture.origin + '/mcp',
    transport: 'http', auth: 'headers', headers: [{ name: 'Authorization', required: true }], local: true,
    token: { header: 'Authorization', label: 'Token' } }
  const network = async () => { throw new Error('Local connectors must not use the public network.') }
  const app = await boot({ catalog: new Catalog([entry]), network })
  let client
  t.after(async () => {
    await client?.close()
    await app.close()
    await fixture.close()
    await db.query('DROP SCHEMA ' + schema + ' CASCADE')
    await db.end()
  })
  const api = adminApi(app.origin, adminToken)
  await api('/session', { method: 'POST', data: { token: adminToken } })
  await api('/workspaces', { method: 'POST', data: { id: 'w', label: 'W' }, status: 201 })
  await api('/workspaces/w/groups', { method: 'POST', data: { id: 'g', label: 'G' }, status: 201 })
  await api('/workspaces/w/groups/g/upstreams/install', {
    method: 'POST', data: { id: 'local', entry: entry.id, authorize: false, headers: { Authorization: 'Bearer ' + secret }, account: 'owner@example.com' }, status: 201,
  })
  const agent = await api('/workspaces/w/groups/g/agents', { method: 'POST', data: { id: 'a', label: 'A' }, status: 201 })
  ;({ client } = await connect(app.origin, agent.token))
  assert.deepEqual(await tool(client, 'local__echo', { value: 'hi' }), { value: 'hi', count: 1 })
  assert.match(client.getInstructions(), /\n- local: owner@example\.com/)
})
