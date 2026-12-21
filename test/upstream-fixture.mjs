import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema,
  ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ListToolsRequestSchema,
  ReadResourceRequestSchema, SubscribeRequestSchema, UnsubscribeRequestSchema, isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js'

const resourceUri = 'file:///fixture/note'
const echo = {
  name: 'echo', description: 'Echo a value and count calls in this upstream session.',
  inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
  outputSchema: { type: 'object', properties: { value: { type: 'string' }, count: { type: 'integer' } }, required: ['value', 'count'] },
}
const long = { name: '_long-name/' + 'a'.repeat(70), inputSchema: { type: 'object' } }
const fail = { name: 'fail', inputSchema: { type: 'object' } }
const whoami = { name: 'whoami', inputSchema: { type: 'object' } }

export function fixture() {
  const server = new Server({ name: 'switchboard-test-upstream', version: '1.0.0' }, {
    capabilities: { tools: { listChanged: true }, prompts: {}, resources: { listChanged: true, subscribe: true } },
    instructions: 'Fixture upstream: call echo with a value.',
  })
  let calls = 0
  const subscribed = new Set()
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
    if (params?.cursor === 'second') return { tools: [fail, long, whoami] }
    return { tools: [echo], nextCursor: 'second' }
  })
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    if (params.name === 'fail') return { isError: true, content: [{ type: 'text', text: 'Fixture error' }] }
    if (params.name === 'whoami') return { content: [{ type: 'text', text: 'Signed in as fixture@example.com' }] }
    if (params.name === long.name) return { content: [{ type: 'text', text: long.name }] }
    const result = { value: params.arguments.value, count: ++calls }
    if (params._meta?.progressToken !== undefined) {
      await extra.sendNotification({ method: 'notifications/progress', params: { progressToken: params._meta.progressToken, progress: 1 } })
    }
    if (subscribed.has(resourceUri)) await server.sendResourceUpdated({ uri: resourceUri })
    return {
      structuredContent: result,
      content: [{ type: 'text', text: result.value }, { type: 'resource_link', uri: resourceUri, name: 'Note' }],
    }
  })
  server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [{ uri: resourceUri, name: 'Fixture resource' }] }))
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({
    resourceTemplates: [{ uriTemplate: 'file:///fixture/{name}', name: 'Fixture template' }],
  }))
  server.setRequestHandler(ReadResourceRequestSchema, ({ params }) => ({
    contents: [{ uri: params.uri, text: 'Read ' + params.uri }],
  }))
  server.setRequestHandler(SubscribeRequestSchema, ({ params }) => {
    subscribed.add(params.uri)
    return {}
  })
  server.setRequestHandler(UnsubscribeRequestSchema, ({ params }) => {
    subscribed.delete(params.uri)
    return {}
  })
  server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: [{ name: 'fixture-prompt' }] }))
  server.setRequestHandler(GetPromptRequestSchema, () => ({
    messages: [{ role: 'user', content: { type: 'text', text: 'Fixture prompt' } }],
  }))
  return server
}

export async function remoteFixture(secret) {
  const peers = new Map()
  const http = createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== 'Bearer ' + secret) {
        res.writeHead(401).end()
        return
      }
      const url = new URL(req.url, 'http://localhost')
      if (url.pathname === '/events' && req.method === 'GET') {
        const transport = new SSEServerTransport('/legacy-message', res)
        const server = fixture()
        transport.onclose = () => { peers.delete(transport.sessionId) }
        peers.set(transport.sessionId, { server, transport })
        await server.connect(transport)
        return
      }
      if (url.pathname === '/legacy-message') {
        const session = peers.get(url.searchParams.get('sessionId'))
        if (!session) return res.writeHead(404).end()
        return session.transport.handlePostMessage(req, res)
      }
      const sessionId = req.headers['mcp-session-id']
      if (sessionId) {
        const session = peers.get(sessionId)
        if (!session) return res.writeHead(404).end()
        return session.transport.handleRequest(req, res)
      }
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const data = JSON.parse(Buffer.concat(chunks).toString())
      if (!isInitializeRequest(data)) return res.writeHead(400).end()
      const server = fixture()
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: id => { peers.set(id, { server, transport }) },
      })
      transport.onclose = () => { if (transport.sessionId) peers.delete(transport.sessionId) }
      await server.connect(transport)
      await transport.handleRequest(req, res, data)
    })().catch(() => {
      if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    origin: 'http://127.0.0.1:' + http.address().port,
    peers,
    async close() {
      await Promise.allSettled([...peers.values()].map(peer => peer.server.close()))
      await new Promise(resolve => http.close(resolve))
    },
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await fixture().connect(new StdioServerTransport())
}
