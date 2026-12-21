import type { OAuth } from './oauth.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  PromptListChangedNotificationSchema, ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema, ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { digest, Problem } from './domain.js'
import type { Settings } from './domain.js'
import type { Upstream } from './store.js'

export const operationTimeout = 60_000
const connectTimeout = 8_000

const maxNamespacedLength = 48

export function namespacedName(id: string, name: string) {
  const full = `${id}__${name}`
  if (full.length <= maxNamespacedLength && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) return full
  const hash = digest(name).slice(0, 10)
  const room = maxNamespacedLength - id.length - 3 - hash.length - 1
  const stem = name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, Math.max(0, room)).replace(/_+$/, '')
  return stem ? `${id}___${stem}_${hash}` : `${id}___${hash}`
}

export function normalizeNamespaced(name: string) {
  return name.startsWith('ws.') ? 'ws_' + name.slice(3) : name
}

export function upstreamUri(id: string, uri: string) {
  return `switchboard-upstream://${id}/${uri}`
}

export function separateUri(uri: string) {
  const result = /^switchboard-upstream:\/\/((?:ws[_.])?[a-z][a-z0-9-]{0,23})\/(.+)$/s.exec(uri)
  if (!result) throw new Problem(404, 'Resource is unavailable.')
  return { id: normalizeNamespaced(result[1]), original: result[2] }
}

export function namespaceContent<T>(id: string, content: T): T {
  if (typeof content !== 'object' || content === null || !('type' in content)) return content
  if (content.type === 'resource_link' && 'uri' in content && typeof content.uri === 'string') {
    return { ...content, uri: upstreamUri(id, content.uri) }
  }
  if (content.type === 'resource' && 'resource' in content && typeof content.resource === 'object' &&
      content.resource !== null && 'uri' in content.resource && typeof content.resource.uri === 'string') {
    return { ...content, resource: { ...content.resource, uri: upstreamUri(id, content.resource.uri) } }
  }
  return content
}

export async function collect<T>(fetchPage: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>) {
  const items: T[] = []
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await fetchPage(cursor)
    items.push(...page.items)
    cursor = page.nextCursor
    if (items.length > 10000 || (cursor !== undefined && (cursors.has(cursor) || cursors.size >= 99))) {
      throw new Problem(502, 'Upstream catalog exceeded the pagination limit.')
    }
    if (cursor !== undefined) cursors.add(cursor)
  } while (cursor !== undefined)
  return items
}

function makeTransport(upstream: Upstream, settings: Settings, oauth: OAuth, onLost: () => void): Transport {
  const config = upstream.config
  if (config.transport === 'stdio') {
    if (!Object.hasOwn(settings.commands, config.command)) throw new Problem(503, 'Stdio alias is unavailable.')
    const { command, args, cwd, env } = settings.commands[config.command]
    const childEnv = Object.fromEntries(env.flatMap(key => {
      const value = process.env[key]
      return value === undefined ? [] : [[key, value]]
    }))
    return new StdioClientTransport({ command, args, cwd, env: childEnv, stderr: 'ignore' })
  }
  const endpoint = new URL(config.url)
  const scopedFetch: FetchLike = async (input, init) => {
    if (new URL(input).origin !== endpoint.origin) throw new Error('Cross-origin upstream request rejected.')
    const headers = new Headers(init?.headers)
    for (const [key, value] of Object.entries(config.headers ?? {})) headers.set(key, value)
    const token = upstream.oauth ? await oauth.token(upstream) : undefined
    if (token) headers.set('Authorization', 'Bearer ' + token)
    // Library entries are public HTTPS except local ones (http, served by Compose next to the gateway).
    const request = upstream.catalogId && endpoint.protocol === 'https:' ? oauth.publicRequest : fetch
    const response = await request(input, { ...init, headers, redirect: 'error' })
    if (response.status === 401 && token) {
      // Rotate credentials for the next explicit call without replaying the current operation.
      try { await oauth.token(upstream, token) } catch { /* The dashboard can reconnect this account. */ }
      onLost()
    }
    if (response.status === 404 || response.status === 410) onLost()
    return response
  }
  if (config.transport === 'sse') {
    return new SSEClientTransport(endpoint, { fetch: scopedFetch })
  }
  return new StreamableHTTPClientTransport(endpoint, { fetch: scopedFetch })
}

type Events = {
  changed: (kind: 'tools' | 'resources' | 'prompts') => void
  updated: (id: string, uri: string) => void
  disconnected: (id: string) => void
}

export class Peer {
  readonly client = new Client({ name: 'mcp-switchboard', version: '1.0.0' })
  readonly startupTimeout: number
  private readonly transport: Transport
  private toolCache?: ReturnType<Peer['loadTools']>
  private toolCacheUntil = 0
  private closed = false
  private ready = false

  constructor(upstream: Upstream, settings: Settings, oauth: OAuth, events: Events, onclose: () => void) {
    this.startupTimeout = upstream.catalogId === 'io.github.taylorwilsdon/google-workspace-mcp' ? 50_000 : connectTimeout
    this.transport = makeTransport(upstream, settings, oauth, () => {
      if (!this.ready || this.closed) return
      this.closed = true
      onclose()
      void this.client.close().catch(() => {})
    })
    this.client.onclose = onclose
    this.client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      this.toolCache = undefined
      events.changed('tools')
    })
    this.client.setNotificationHandler(ResourceListChangedNotificationSchema, () => events.changed('resources'))
    this.client.setNotificationHandler(PromptListChangedNotificationSchema, () => events.changed('prompts'))
    this.client.setNotificationHandler(ResourceUpdatedNotificationSchema, notification =>
      events.updated(upstream.id, upstreamUri(upstream.id, notification.params.uri)))
  }

  get dropped() { return this.closed }

  async connect() {
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        this.client.connect(this.transport, { timeout: this.startupTimeout }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Connection timed out.')), this.startupTimeout)
        }),
      ])
      this.ready = true
    } catch (error) {
      await this.close()
      // Keep the specific reason (expired sign-in, timeout) so agents and the dashboard can say what to fix.
      if (error instanceof Problem) throw error
      const message = error instanceof Error ? error.message : String(error)
      if (message === 'Connection timed out.') throw new Problem(504, `The upstream MCP did not answer within ${this.startupTimeout / 1000} s.`)
      console.warn('Upstream connect failed:', message)
      throw new Problem(502, 'Unable to connect to the upstream MCP: ' + message.slice(0, 200))
    } finally {
      clearTimeout(timer)
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    if (this.transport instanceof StreamableHTTPClientTransport && this.transport.sessionId) {
      const timer = setTimeout(() => { void this.client.close().catch(() => {}) }, 500)
      try { await this.transport.terminateSession() } catch { /* Closing the local transport still releases the connection. */ }
      finally { clearTimeout(timer) }
    }
    await this.client.close().catch(() => {})
  }

  private loadTools() {
    return collect(async cursor => {
      const { tools, nextCursor } = await this.client.listTools({ cursor }, { timeout: this.startupTimeout })
      return { items: tools, nextCursor }
    })
  }

  tools(refresh = false) {
    if (refresh || !this.toolCache || Date.now() >= this.toolCacheUntil) {
      const pending = this.loadTools()
      this.toolCache = pending
      this.toolCacheUntil = Date.now() + 30_000
      void pending.catch(() => {
        if (this.toolCache === pending) this.toolCache = undefined
      })
    }
    return this.toolCache
  }
}

export class Upstreams {
  private readonly peers = new Map<string, { version: string; pending: Promise<Peer>; peer: Peer }>()
  private readonly retryAt = new Map<string, { at: number; error: Problem }>()

  constructor(private readonly settings: Settings, private readonly oauth: OAuth, private readonly events: Events) {}

  get(upstream: Upstream) {
    const existing = this.peers.get(upstream.id)
    if (existing?.version === upstream.version) return existing.pending
    if (existing) this.remove(upstream.id)
    const failed = this.retryAt.get(upstream.id)
    if (failed && Date.now() < failed.at) {
      // Repeat the last failure's reason during the backoff rather than a vaguer message.
      throw failed.error
    }
    const peer = new Peer(upstream, this.settings, this.oauth, this.events, () => {
      if (this.peers.get(upstream.id)?.peer !== peer) return
      this.peers.delete(upstream.id)
      this.events.disconnected(upstream.id)
    })
    const pending = peer.connect().then(() => peer).catch(error => {
      const current = this.peers.get(upstream.id)
      if (current?.peer === peer) this.peers.delete(upstream.id)
      if (!current || current.peer === peer) {
        this.retryAt.set(upstream.id, { at: Date.now() + 3000, error: error instanceof Problem ? error : new Problem(502, 'Upstream is temporarily unavailable.') })
      }
      throw error
    })
    this.peers.set(upstream.id, { version: upstream.version, pending, peer })
    return pending
  }

  remove(id: string) {
    this.retryAt.delete(id)
    const current = this.peers.get(id)
    this.peers.delete(id)
    return current?.peer.close()
  }

  async retain(allowed: Map<string, string>) {
    await Promise.all([...this.peers].filter(([id, entry]) => allowed.get(id) !== entry.version).map(([id]) => this.remove(id)))
    for (const id of this.retryAt.keys()) {
      if (!allowed.has(id)) this.retryAt.delete(id)
    }
  }
}

export async function inspectUpstream(upstream: Upstream, settings: Settings, oauth: OAuth) {
  const peer = new Peer(upstream, settings, oauth, { changed: () => {}, updated: () => {}, disconnected: () => {} }, () => {})
  try {
    await peer.connect()
    return { server: peer.client.getServerVersion(), capabilities: peer.client.getServerCapabilities() }
  } finally {
    await peer.close()
  }
}
