import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import * as z from 'zod'
import { description, digest, label, Problem, seal, secretMatches, slug, taskFields, taskUpdate, topicName, unseal, upstreamInput } from './domain.js'
import type { Settings } from './domain.js'
import { Catalog } from './catalog.js'
import { OAuth, clientMetadata } from './oauth.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { Gateway } from './gateway.js'
import type { Session } from './gateway.js'
import { Store } from './store.js'
import type { UpstreamScope } from './store.js'
import { inspectUpstream } from './upstream.js'

const groupInput = z.strictObject({ label })
const oauthClientInput = z.strictObject({
  issuer: z.url({ protocol: /^https$/ }).max(2048), client_id: z.string().min(1).max(512),
  client_secret: z.string().min(1).max(2048).optional(),
})
const catalogInput = z.strictObject({
  entry: z.string().min(1).max(200), id: slug, authorize: z.boolean().default(false),
  headers: z.record(z.string(), z.string()).optional(), client: oauthClientInput.optional(),
  account: z.string().trim().min(1).max(200).optional(),
})
const agentInput = z.strictObject({ label })
const topicInput = z.strictObject({ topic: topicName, description: description.default('') })
const adminToken = z.strictObject({ token: z.string().max(512) })
const adminPassword = z.strictObject({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  password: z.string().min(1).max(256),
})
const adminLogin = z.union([adminToken, adminPassword])
const adminLoginInput = adminPassword.extend({ ...adminToken.shape, password: adminPassword.shape.password.min(12) })
const cookieScope = 'admin-session'
const sessionSeconds = 8 * 60 * 60
const passwordWindowMs = 60_000
const passwordAttemptLimit = 6
const maxBody = 1024 * 1024

function passwordVerifier(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 65_536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key))
  })
}

function bodyType(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new Problem(415, 'Use application/json.')
  }
}

async function body(req: IncomingMessage): Promise<unknown> {
  bodyType(req)
  if (Number(req.headers['content-length']) > maxBody) throw new Problem(413, 'Request is too large.')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > maxBody) throw new Problem(413, 'Request is too large.')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new Problem(400, 'Invalid JSON.')
  }
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

function rpcError(res: ServerResponse, status: number, code: number, message: string) {
  json(res, status, { jsonrpc: '2.0', id: null, error: { code, message } })
}

function errorFor(error: unknown) {
  if (error instanceof Problem) return error
  if (error instanceof z.ZodError) {
    const first = error.issues[0]
    const field = first?.path.join('.')
    return new Problem(400, field ? `${field} · ${first.message}` : first?.message || 'Invalid request.')
  }
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
    return new Problem(409, 'This ID already exists.')
  }
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23503') {
    return new Problem(409, 'Related configuration changed. Refresh and retry.')
  }
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  console.error('Request failed internally.', typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : '')
  return new Problem(500, 'Internal server error.')
}

export async function application(settings: Settings, options: { catalog?: Catalog; network?: FetchLike } = {}) {
  const catalog = options.catalog ?? await Catalog.load()
  const sources = [
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/app.css', 'app.css', 'text/css; charset=utf-8'],
    ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ] as const
  const assets = new Map(await Promise.all(sources.map(async ([route, file, type]) =>
    [route, { type, data: await readFile(new URL(`../web/${file}`, import.meta.url)) }] as const)))
  const store = new Store(settings)
  try { await store.migrate() } catch (error) {
    await store.pool.end()
    throw error
  }
  const oauth = new OAuth(store, settings, options.network)
  const gateway = new Gateway(store, settings, oauth)
  const secure = settings.publicUrl.protocol === 'https:'
  const cookieName = secure ? '__Host-switchboard' : 'switchboard'
  const adminFingerprint = digest(settings.token)
  let passwordAttempts: number[] = []
  let passwordChecks = 0

  function setCookie(res: ServerResponse, value: string, maxAge: number) {
    res.setHeader('Set-Cookie', `${cookieName}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`)
  }

  function signIn(res: ServerResponse, passwordVersion?: string) {
    const session = { until: Date.now() + sessionSeconds * 1000, admin: adminFingerprint, nonce: randomUUID(), passwordVersion }
    setCookie(res, seal(session, settings.encryptionKey, cookieScope), sessionSeconds)
    return json(res, 200, { authenticated: true })
  }

  async function isAdmin(req: IncomingMessage) {
    const cookie = req.headers.cookie?.split(';').map(term => term.trim())
      .find(term => term.startsWith(cookieName + '='))?.slice(cookieName.length + 1)
    if (!cookie) return false
    let passwordVersion: string | undefined
    try {
      const session = unseal<{ until: number; admin: string; passwordVersion?: string }>(cookie, settings.encryptionKey, cookieScope)
      if (!(session.until > Date.now()) || !secretMatches(session.admin, adminFingerprint)) return false
      passwordVersion = session.passwordVersion
    } catch {
      return false
    }
    return passwordVersion === undefined || (await store.adminLoginMetadata())?.version === passwordVersion
  }

  async function signInWithPassword(res: ServerResponse, { email, password }: z.output<typeof adminPassword>) {
    const now = Date.now()
    passwordAttempts = passwordAttempts.filter(time => now - time < passwordWindowMs)
    if (passwordAttempts.length >= passwordAttemptLimit || passwordChecks >= 2) {
      const retry = passwordAttempts.length >= passwordAttemptLimit ?
        Math.ceil((passwordAttempts[0] + passwordWindowMs - now) / 1000) : 1
      res.setHeader('Retry-After', retry)
      throw new Problem(429, 'Too many sign-in attempts. Try again shortly.')
    }
    passwordAttempts.push(now)
    passwordChecks++
    try {
      const login = await store.adminLogin()
      if (!login) throw new Problem(401, 'Email or password is incorrect.')
      const key = await passwordVerifier(password, login.salt)
      if (!timingSafeEqual(key, login.verifier) || !secretMatches(email, login.email)) {
        throw new Problem(401, 'Email or password is incorrect.')
      }
      passwordAttempts = []
      return signIn(res, login.version)
    } finally {
      passwordChecks--
    }
  }

  function originAllowed(req: IncomingMessage) {
    return req.headers.origin === settings.publicUrl.origin
  }

  async function mcp(req: IncomingMessage, res: ServerResponse) {
    if (req.headers.origin !== undefined && !originAllowed(req)) {
      return rpcError(res, 403, -32000, 'Origin is not allowed.')
    }
    const method = req.method
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      res.setHeader('Allow', 'GET, POST, DELETE')
      return rpcError(res, 405, -32000, 'Method not allowed.')
    }
    const token = /^Bearer (sb_[A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1]
    let identity = token ? await store.identify(token) : undefined
    if (!token || !identity) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="MCP Switchboard"')
      return rpcError(res, 401, -32000, 'An agent bearer credential is required.')
    }
    const sessionId = req.headers['mcp-session-id']
    let session: Session | undefined
    let parsed: unknown
    if (sessionId !== undefined) {
      const existing = typeof sessionId === 'string' ? gateway.sessions.get(sessionId) : undefined
      if (!existing?.accepts(identity)) {
        return rpcError(res, 404, -32001, 'MCP session not found. Initialize a new session.')
      }
    } else if (method !== 'POST') {
      return rpcError(res, 400, -32000, 'Mcp-Session-Id is required.')
    }
    if (method === 'POST') {
      parsed = await body(req)
      // The agent may have moved or lost its key while the request body was arriving.
      identity = await store.identify(token)
      if (!identity) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="MCP Switchboard"')
        return rpcError(res, 401, -32000, 'An agent bearer credential is required.')
      }
    }
    if (sessionId === undefined) {
      if (!isInitializeRequest(parsed)) return rpcError(res, 400, -32000, 'Initialize an MCP session first.')
      session = await gateway.open(identity)
    } else {
      const existing = gateway.sessions.get(sessionId as string)
      if (!existing?.accepts(identity)) return rpcError(res, 404, -32001, 'MCP session not found. Initialize a new session.')
      session = existing
    }
    session.touched = Date.now()
    session.inUse++
    let released = false
    const release = () => {
      if (released) return
      released = true
      session.inUse--
      session.touched = Date.now()
    }
    res.once('close', release)
    res.once('finish', release)
    try {
      if (method === 'GET') res.setHeader('X-Accel-Buffering', 'no')
      await session.handleRequest(req, res, parsed)
    } finally {
      if (!session.transport.sessionId) await session.close()
    }
  }

  async function entityBody(req: IncomingMessage, existing?: string) {
    const raw = await body(req)
    if (existing !== undefined) return { id: slug.parse(existing), data: raw }
    if (!raw || typeof raw !== 'object' || !('id' in raw)) throw new Problem(400, 'ID is required.')
    const { id, ...data } = raw
    return { id: slug.parse(id), data }
  }

  async function adminUpstreams(req: IncomingMessage, res: ServerResponse, scope: UpstreamScope, parts: string[]) {
    const method = req.method
    const create = parts.length === 0 && method === 'POST'
    const edit = parts.length === 1 && method === 'PUT'
    if (create || edit) {
      const { id, data } = await entityBody(req, parts[0])
      const item = await store.saveUpstream(scope, id, upstreamInput.parse(data), create)
      gateway.changed(scope)
      return json(res, create ? 201 : 200, item)
    }
    if (parts.length === 1 && method === 'DELETE') {
      await store.deleteUpstream(scope, slug.parse(parts[0]))
      gateway.changed(scope)
      return json(res, 200, { deleted: true })
    }
    if (parts.length === 2 && method === 'POST' && parts[1] === 'test') {
      return json(res, 200, await inspectUpstream(await store.getUpstream(scope, slug.parse(parts[0])), settings, oauth))
    }
    if (parts.length === 1 && method === 'POST' && parts[0] === 'install') {
      const input = catalogInput.parse(await body(req))
      const entry = catalog.get(input.entry)
      const config = upstreamInput.parse({
        label: entry.title, transport: entry.transport, url: entry.url, enabled: true, headers: input.headers,
      })
      if (input.authorize) {
        if (input.headers) throw new Problem(400, 'Use OAuth or request headers for this connection.')
        return json(res, 200, await oauth.start({
          scope, id: input.id, config, catalogId: entry.id, authorizationScope: entry.oauthScope,
        }, input.client))
      }
      if (entry.auth === 'oauth') throw new Problem(400, 'This connector requires OAuth.')
      if (entry.auth === 'headers' && !Object.values(input.headers ?? {}).some(Boolean)) {
        throw new Problem(400, 'Enter the request credentials for this connector.')
      }
      const saved = await store.saveUpstream(scope, input.id, config, true, { catalogId: entry.id, account: input.account })
      gateway.changed(scope)
      return json(res, 201, saved)
    }
    if (parts.length === 2 && method === 'POST' && parts[1] === 'authorize') {
      const id = slug.parse(parts[0])
      const upstream = await store.getUpstream(scope, id)
      if (!upstream.oauth || !upstream.catalogId) throw new Problem(400, 'This connection has no OAuth account.')
      const input = z.strictObject({ client: oauthClientInput.optional() }).parse(await body(req))
      const credentials = await store.oauthCredentials(upstream)
      return json(res, 200, await oauth.start({
        scope, id, config: upstream.config, catalogId: upstream.catalogId, version: upstream.version,
        authorizationScope: catalog.find(upstream.catalogId)?.oauthScope,
      }, input.client ?? credentials.client))
    }
    throw new Problem(404, 'Route not found.')
  }

  async function admin(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL) {
    const method = req.method
    if (method !== 'GET' && !originAllowed(req)) throw new Problem(403, 'Origin is not allowed.')
    if (parts.length === 1 && parts[0] === 'session') {
      if (method === 'POST') {
        const input = adminLogin.parse(await body(req))
        if ('email' in input) return signInWithPassword(res, input)
        if (!secretMatches(input.token, settings.token)) throw new Problem(401, 'Invalid admin token.')
        return signIn(res)
      }
      if (method === 'DELETE') {
        setCookie(res, '', 0)
        return json(res, 200, { authenticated: false })
      }
      if (method === 'GET') return json(res, 200, {
        authenticated: await isAdmin(req), passwordEnabled: Boolean(await store.adminLoginMetadata()),
      })
    }
    if (!await isAdmin(req)) throw new Problem(401, 'Sign in to the dashboard.')
    if (parts.length === 1 && parts[0] === 'admin-login') {
      if (method === 'GET') return json(res, 200, { email: (await store.adminLoginMetadata())?.email ?? null })
      if (method === 'PUT') {
        const { email, password, token } = adminLoginInput.parse(await body(req))
        if (!secretMatches(token, settings.token)) throw new Problem(403, 'Invalid admin token.')
        const salt = randomBytes(16)
        const version = await store.saveAdminLogin(email, salt, await passwordVerifier(password, salt))
        passwordAttempts = []
        return signIn(res, version)
      }
    }
    if (parts.length === 1 && parts[0] === 'settings' && method === 'GET') {
      return json(res, 200, { endpoint: new URL('/mcp', settings.publicUrl).href, commands: Object.keys(settings.commands), retention: settings.retention })
    }
    if (parts[0] === 'connectors' && parts.length === 1 && method === 'GET') {
      const query = z.string().max(200).parse(url.searchParams.get('q') ?? '')
      const auth = z.enum(['', 'oauth', 'headers', 'none', 'discover']).parse(url.searchParams.get('auth') ?? '')
      const offset = z.coerce.number().int().min(0).max(10000).parse(url.searchParams.get('offset') ?? 0)
      return json(res, 200, { ...catalog.list(query, auth, offset), oauthCallback: settings.oauthCallback?.href })
    }
    if (parts[0] !== 'workspaces') throw new Problem(404, 'Route not found.')
    if (parts.length === 1) {
      if (method === 'GET') return json(res, 200, { workspaces: await store.workspaces() })
      if (method === 'POST') {
        const data = groupInput.extend({ id: slug }).parse(await body(req))
        return json(res, 201, await store.saveWorkspace(data.id, data.label, true))
      }
    }
    const workspace = slug.parse(parts[1])
    if (parts.length === 2) {
      if (method === 'GET') return json(res, 200, await store.workspace(workspace))
      if (method === 'PATCH') return json(res, 200, await store.saveWorkspace(workspace, groupInput.parse(await body(req)).label, false))
      if (method === 'DELETE') {
        await store.deleteWorkspace(workspace)
        gateway.closeMatching({ workspace })
        return json(res, 200, { deleted: true })
      }
    }
    if (parts[2] === 'upstreams') return adminUpstreams(req, res, { workspace }, parts.slice(3))
    if (parts[2] !== 'groups') throw new Problem(404, 'Route not found.')
    if (parts.length === 3 && method === 'POST') {
      const data = groupInput.extend({ id: slug }).parse(await body(req))
      return json(res, 201, await store.saveGroup(workspace, data.id, data.label, true))
    }
    const groupSlug = slug.parse(parts[3])
    const group = await store.groupKey(workspace, groupSlug)
    const scope = { group }
    if (parts.length === 4) {
      if (method === 'GET') return json(res, 200, await store.group(group))
      if (method === 'PATCH') return json(res, 200, await store.saveGroup(workspace, groupSlug, groupInput.parse(await body(req)).label, false))
      if (method === 'DELETE') {
        await store.deleteGroup(group)
        gateway.closeMatching(scope)
        return json(res, 200, { deleted: true })
      }
    }
    const section = parts[4]
    if (section === 'upstreams') return adminUpstreams(req, res, scope, parts.slice(5))
    if (section === 'topics' && parts.length === 5) {
      if (method === 'POST') {
        const data = topicInput.parse(await body(req))
        const result = await store.createTopic(group, data.topic, data.description)
        if (result.created) gateway.topicsChanged(group)
        return json(res, result.created ? 201 : 200, result)
      }
      if (method === 'GET') return json(res, 200, await store.readTopic(group, topicName.parse(url.searchParams.get('name')), undefined, 20))
    }
    if (section === 'tasks') {
      // The dashboard signs its edits as "dashboard".
      if (parts.length === 5 && method === 'POST') return json(res, 201, await store.createTask(group, 'dashboard', taskFields.parse(await body(req))))
      const number = Number(parts[5])
      if (parts.length === 6 && Number.isSafeInteger(number) && number > 0) {
        if (method === 'GET') return json(res, 200, await store.task(group, number))
        if (method === 'PATCH') return json(res, 200, await store.updateTask(group, number, 'dashboard', taskUpdate.parse(await body(req))))
      }
    }
    if (section === 'locks' && parts.length === 6 && method === 'DELETE') {
      return json(res, 200, { released: await store.forceReleaseLock(group, parts[5]) })
    }
    if (section === 'agents') {
      const create = parts.length === 5 && method === 'POST'
      const edit = parts.length === 6 && method === 'PUT'
      if (create || edit) {
        const { id, data } = await entityBody(req, parts[5])
        return json(res, create ? 201 : 200, await store.saveAgent(group, id, agentInput.parse(data), create))
      }
      if (parts.length === 6 && method === 'DELETE') {
        const id = slug.parse(parts[5])
        await store.deleteAgent(group, id)
        gateway.closeMatching(scope, id)
        return json(res, 200, { deleted: true })
      }
    }
    if (section === 'agents' && parts[6] === 'group-access') {
      const id = slug.parse(parts[5])
      if (parts.length === 7 && method === 'GET') {
        return json(res, 200, { groups: await store.groupAccess(group, id) })
      }
      if (parts.length === 8 && (method === 'PUT' || method === 'DELETE')) {
        const target = slug.parse(parts[7])
        const granted = method === 'PUT'
        await store.saveGroupAccess(group, id, workspace, target, granted)
        return json(res, 200, { granted })
      }
    }
    if (section === 'agents' && parts.length === 7 && method === 'POST') {
      const id = slug.parse(parts[5])
      if (parts[6] === 'rotate') {
        const agent = await store.rotateAgent(group, id)
        gateway.closeMatching(scope, id)
        return json(res, 200, agent)
      }
    }
    throw new Problem(404, 'Route not found.')
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000')
    void (async () => {
      const url = new URL(req.url ?? '/', settings.publicUrl)
      if (url.pathname === '/mcp') return mcp(req, res)
      if (url.pathname === '/oauth/client-metadata' && req.method === 'GET' &&
        settings.publicUrl.protocol === 'https:' && settings.oauthCallback?.protocol === 'https:') {
        return json(res, 200, clientMetadata(settings.oauthCallback.href))
      }
      if (url.pathname === '/oauth/callback' && req.method === 'GET' && settings.oauthCallback &&
        req.headers.host === settings.oauthCallback.host) {
        const dashboard = new URL('/', settings.publicUrl)
        try {
          const scope = await oauth.finish(url.searchParams.get('state') ?? '',
            url.searchParams.has('error') ? null : url.searchParams.get('code'), url.searchParams.get('iss'))
          if (scope) gateway.changed(scope)
          dashboard.hash = scope ? 'oauth=connected' : 'oauth=cancelled'
        } catch {
          dashboard.hash = 'oauth=failed'
        }
        res.writeHead(303, { Location: dashboard.href }).end()
        return
      }
      if (url.pathname === '/healthz' && req.method === 'GET') {
        try {
          await store.pool.query('SELECT 1')
          return json(res, 200, { ok: true })
        } catch {
          return json(res, 503, { ok: false })
        }
      }
      if (url.pathname.startsWith('/api/')) {
        const parts = url.pathname.slice(5).split('/').map(part => {
          try { return decodeURIComponent(part) } catch { throw new Problem(400, 'Invalid path.') }
        })
        return admin(req, res, parts, url)
      }
      const asset = assets.get(url.pathname as typeof sources[number][0])
      if (!asset || !['GET', 'HEAD'].includes(req.method ?? '')) throw new Problem(404, 'Route not found.')
      res.writeHead(200, { 'Content-Type': asset.type })
      res.end(req.method === 'HEAD' ? undefined : asset.data)
    })().catch(error => {
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy()
        return
      }
      const problem = errorFor(error)
      if (!req.complete) res.setHeader('Connection', 'close')
      if (req.url?.split('?')[0] === '/mcp') rpcError(res, problem.status, -32000, problem.message)
      else json(res, problem.status, { error: problem.message })
    })
  })

  async function close() {
    const stopping = new Promise<void>((resolve, reject) => server.close(error =>
      error && server.listening ? reject(error) : resolve()))
    const timer = setTimeout(() => server.closeAllConnections(), 3000).unref()
    try {
      await gateway.close()
      await oauth.close()
      await stopping
    } finally {
      clearTimeout(timer)
      await store.pool.end()
    }
  }
  let closing: Promise<void> | undefined
  return { server, close: () => closing ??= close() }
}
