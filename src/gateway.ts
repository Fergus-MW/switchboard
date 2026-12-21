import { accountFromTokens, authorizationExpired, type OAuth } from './oauth.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema, ErrorCode, GetPromptRequestSchema, ListPromptsRequestSchema, ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema, ListToolsRequestSchema, McpError, ReadResourceRequestSchema,
  SubscribeRequestSchema, ToolSchema, UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import * as z from 'zod'
import { description, label, Problem, sequence, slug, taskFields, taskStatuses, taskUpdate, topicName } from './domain.js'
import type { Settings } from './domain.js'
import type { Identity, LockRow, Store, TaskComment, TaskRow, Upstream, UpstreamScope } from './store.js'
import {
  collect, namespaceContent, namespacedName, normalizeNamespaced, operationTimeout, separateUri, Upstreams, upstreamUri,
} from './upstream.js'
import type { Peer } from './upstream.js'

const empty = z.strictObject({})
const topicArg = z.strictObject({ topic: topicName })
const messageArgs = z.strictObject({
  content: z.string().min(1).max(8000).refine(content => content.trim().length > 0 && !content.includes('\0')),
  idempotencyKey: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
})
// Sent at every initialize, so keep it short; detail lives in switchboard_drive_transfer_guide.
const uploadInstructions = 'Upload files without pasting their contents: call create_drive_file (or update_drive_file, import_to_google_*) ' +
  'with return_upload_url true, file_name, mime_type and folder_id, then HTTP PUT the bytes to the returned URL (no auth header) ' +
  'from wherever the file is. Fallbacks: a script calling this endpoint with base64_content and base64_sha256, or fileUrl.'
const driveTransferInstructions = [
  uploadInstructions,
  'To copy Google Drive files between accounts while preserving sharing, use an authorized MCP session for each account. Check the workspace and group with switchboard_groups and verify the source and destination folders using their respective connections.',
  'On the source connection, use get_drive_file_download_url to export Google Docs as DOCX and Google Sheets as XLSX. Save the returned bytes or download the returned attachment URL with a host file tool before leaving the source session. A file_path passed to the connector refers to the connector host.',
  'Encode the bytes programmatically and import on the destination connection with import_to_google_doc or import_to_google_sheets. Pass base64_content, base64_sha256 (hex SHA-256 of the original bytes), file_name with its extension, and the destination folder_id. Use the tool names discovered in each session.',
  'Verify the native copies in the destination and update their cross-links using the new file IDs. Keep source files intact and leave existing sharing settings in place. If the host lacks file or byte tools, report which transfer step is blocked.',
].join('\n')
const sessionName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'Use 1–32 lowercase letters, digits or hyphens.')
// A task ID as shown (MAIN-12), with or without the prefix.
const taskId = z.union([z.number().int().positive(), z.string().trim().regex(/^(?:[A-Za-z0-9-]+-)?#?\d{1,9}$/, 'Use a task ID such as MAIN-12.')])
  .transform(id => Number(String(id).match(/\d+$/)![0]))
const assigneeHelp = 'an agent ID, agent/name, a person, or "me"'
const lockResource = z.string().trim().min(1).max(200).regex(/^[\x21-\x7e]+$/, 'Use a resource name without spaces.')
const tools = {
  switchboard_drive_transfer_guide: { description: 'Read how to transfer Drive documents and spreadsheets between authorized Google accounts using file exports and base64 imports.', input: empty },
  switchboard_groups: { description: 'List your current group and the groups you can switch to within this workspace.', input: empty },
  switchboard_switch_group: { description: 'Move to an allowed group in your workspace. After a move, initialize a new session with the same endpoint and agent key.', input: z.strictObject({ group: slug }) },
  switchboard_workspaces: { description: 'List available workspaces and their groups, along with your current workspace and group.', input: empty },
  switchboard_switch_workspace: {
    description: 'Switch directly to a workspace by name or ID without approval. Give a group name or ID if the workspace has multiple groups. Refresh tools after switching.',
    input: z.strictObject({ workspace: label, group: label.optional() }),
  },
  switchboard_list_tools: {
    description: 'List currently available upstream tools and each upstream server\'s instructions in your current workspace and group, plus any upstream that is unavailable and why. Use this after switching workspace or group if your client did not refresh its tool list.',
    input: z.strictObject({ query: z.string().trim().max(120).optional(), includeSchemas: z.boolean().default(false) }),
  },
  switchboard_call_tool: {
    description: 'Invoke a currently available upstream tool by name from switchboard_list_tools. Use this after switching workspace or group if your client has not refreshed its tool list.',
    input: z.strictObject({ name: z.string().min(1).max(128), arguments: z.record(z.string(), z.unknown()).default({}) }),
  },
  switchboard_agents: { description: 'Discover agents in your current group, their connection status, and your own ID.', input: empty },
  switchboard_set_status: {
    description: 'Name this session and say what it is working on, so peers can message it at <agent>/<name>. Call again to update the task.',
    input: z.strictObject({ name: sessionName, task: z.string().trim().min(1).max(200) }),
  },
  switchboard_send_message: {
    description: 'Send a private message to a peer in your group: to is an agent ID, or agent/name for one named session. Reuse the same idempotencyKey if retrying.',
    // Agent ID (the slug pattern), optionally followed by /session-name.
    input: messageArgs.extend({ to: z.string().regex(/^[a-z][a-z0-9-]{0,23}(\/[a-z0-9][a-z0-9-]{0,31})?$/, 'Use an agent ID or agent/name.') }),
  },
  switchboard_reply_message: { description: 'Reply to a message you sent or received in this group. Use its id as replyTo and a new idempotencyKey.', input: messageArgs.extend({ replyTo: z.uuid() }) },
  switchboard_read_messages: {
    description: 'Read your private inbox, outbox, or a conversation thread. Save nextCursor and pass it as after for new messages. Use after "0" for history, or waitSeconds to wait for incoming messages.',
    input: z.strictObject({
      direction: z.enum(['inbox', 'outbox', 'all']).default('inbox'),
      after: sequence.optional(), thread: z.uuid().optional(),
      limit: z.number().int().min(1).max(25).default(20),
      waitSeconds: z.number().int().min(0).max(20).default(0),
      everySession: z.boolean().default(false),
    }),
  },
  switchboard_lock_acquire: {
    description: 'Take an exclusive lock on a shared resource (e.g. a production service) for your group before changing it. ' +
      'Renews if you already hold it. Returns acquired false with the holder if someone else does; waitSeconds retries until it frees.',
    input: z.strictObject({
      resource: lockResource, reason: z.string().trim().min(1).max(500),
      ttlMinutes: z.number().int().min(1).max(240).default(30), details: z.json().optional(),
      waitSeconds: z.number().int().min(0).max(60).default(0),
    }),
  },
  switchboard_lock_release: { description: 'Release a lock you hold.', input: z.strictObject({ resource: lockResource }) },
  switchboard_locks: { description: 'List active locks in your group: resource, holder, reason and expiry.', input: empty },
  switchboard_tasks: {
    description: 'List your group\'s tasks, most active and urgent first. Defaults to open tasks; filter by status, assignee ("me" for yours), label or text.',
    input: z.strictObject({
      status: z.enum([...taskStatuses, 'open', 'all']).default('open'),
      assignee: z.string().trim().min(1).max(100).optional(), label: z.string().trim().min(1).max(40).optional(),
      query: z.string().trim().min(1).max(200).optional(), limit: z.number().int().min(1).max(100).default(50),
    }),
  },
  switchboard_task: { description: 'Read one task with its description and comments.', input: z.strictObject({ id: taskId }) },
  switchboard_task_create: {
    description: `Create a task in your group's tracker. assignee is ${assigneeHelp}. parent is another task's number.`,
    input: taskFields,
  },
  switchboard_task_update: {
    description: `Change a task's fields, add a comment, or both. assignee is ${assigneeHelp}; null unassigns. labels replaces the list.`,
    input: taskUpdate.extend({ id: taskId }),
  },
  switchboard_topics: { description: 'List topics in your group, with their latest message sequence.', input: empty },
  switchboard_create_topic: { description: 'Create a topic in your group. Calling again with the same name returns the existing topic.', input: topicArg.extend({ description: description.default('') }) },
  switchboard_publish: { description: 'Publish a JSON message to an existing topic in your group.', input: topicArg.extend({ payload: z.json() }) },
  switchboard_subscribe: { description: 'Subscribe to a topic for this MCP session. Read using the returned nextCursor to catch up on new messages.', input: topicArg },
  switchboard_unsubscribe: { description: 'Stop receiving resource update notifications for a topic.', input: topicArg },
  switchboard_read_topic: { description: 'Read recent retained messages, or resume after a sequence using nextCursor. Check gap to detect expired messages.', input: topicArg.extend({ after: sequence.optional(), limit: z.number().int().min(1).max(50).default(20) }) },
} satisfies Record<string, { description: string; input: z.ZodObject }>
type Builtin = keyof typeof tools

const entries: Tool[] = Object.entries(tools).map(([name, tool]) => {
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(tool.input, { io: 'input' })
  return ToolSchema.parse({ name, description: tool.description, inputSchema })
})

function asResult(value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }
}

function asMcpError(error: unknown) {
  if (error instanceof Problem) {
    const code = error.status === 404 || error.status === 400 || error.status === 403 ? ErrorCode.InvalidParams : ErrorCode.InternalError
    return new McpError(code, error.message)
  }
  return new McpError(ErrorCode.InternalError, 'The operation failed.')
}

function topicUri(group: string, topic: string) {
  return `switchboard-topic://${group}${topic}`
}

function page<T>(items: T[], cursor?: string) {
  const offset = cursor === undefined ? 0 : Number(cursor)
  if (!Number.isSafeInteger(offset) || offset < 0 || (cursor !== undefined && String(offset) !== cursor)) {
    throw new McpError(ErrorCode.InvalidParams, 'Invalid catalog cursor.')
  }
  return { items: items.slice(offset, offset + 100), nextCursor: offset + 100 < items.length ? String(offset + 100) : undefined }
}

export class Gateway {
  readonly sessions = new Map<string, Session>()
  private readonly pending = new Set<Session>()
  private readonly sweep: NodeJS.Timeout

  constructor(readonly store: Store, readonly settings: Settings, readonly oauth: OAuth) {
    this.sweep = setInterval(() => {
      const cutoff = Date.now() - settings.idleMs
      for (const session of this.sessions.values()) {
        if (!session.inUse && session.touched < cutoff) void session.close()
      }
    }, Math.min(settings.idleMs, 30_000)).unref()
  }

  async open(identity: Identity) {
    if (this.sessions.size + this.pending.size >= this.settings.maxSessions) {
      // Clients often exit without deleting their session, so evict the longest-idle one rather than refuse.
      // ponytail: linear scan, fine at MAX_SESSIONS scale.
      let idlest: Session | undefined
      for (const session of this.sessions.values()) {
        if (!session.inUse && (!idlest || session.touched < idlest.touched)) idlest = session
      }
      if (!idlest) throw new Problem(503, 'MCP session capacity reached.')
      void idlest.close()
    }
    const session = new Session(this, identity)
    this.pending.add(session)
    try {
      await session.start()
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  register(id: string, session: Session) {
    this.pending.delete(session)
    this.sessions.set(id, session)
  }

  drop(session: Session) {
    this.pending.delete(session)
    if (session.transport.sessionId) this.sessions.delete(session.transport.sessionId)
  }

  private matches(identity: Identity, scope: UpstreamScope, agent?: string) {
    const sameScope = 'workspace' in scope ? identity.workspace === scope.workspace : identity.group === scope.group
    return sameScope && (agent === undefined || identity.id === agent)
  }

  changed(scope: UpstreamScope, agent?: string) {
    for (const session of this.sessions.values()) {
      if (this.matches(session.identity, scope, agent)) void session.refresh().catch(() => {})
    }
  }

  closeMatching(scope: UpstreamScope, agent?: string) {
    for (const session of [...this.sessions.values(), ...this.pending]) {
      if (this.matches(session.identity, scope, agent)) void session.close()
    }
  }

  closeMembership(uid: string, membership: string, except?: Session) {
    for (const session of [...this.sessions.values(), ...this.pending]) {
      if (session !== except && session.identity.uid === uid && session.identity.membership === membership) void session.close()
    }
  }

  topicsChanged(group: string) {
    for (const session of this.sessions.values()) {
      if (session.identity.group === group) session.changed('resources')
    }
  }

  published(group: string, topic: string) {
    for (const session of this.sessions.values()) {
      if (session.identity.group === group) session.topicUpdated(topic)
    }
  }

  async groupAgents(identity: Identity, sessionName?: string) {
    const agents = await this.store.groupAgents(identity)
    const connected = new Set([...this.sessions.values()].filter(session => session.connected).map(session => session.identity.membership))
    return agents.map(({ id, label, uid, membership, lastSeen, sessions }) => ({
      id, label, self: uid === identity.uid, connected: connected.has(membership), lastSeen: lastSeen?.toISOString() ?? null,
      // Named sessions seen in the last day; the key is left out when there are none.
      ...(sessions.length && { sessions: sessions.map(session => ({
        name: session.name, task: session.task, connected: this.isConnected(membership, session.name),
        lastSeen: new Date(session.lastSeen).toISOString(),
        ...(uid === identity.uid && session.name === sessionName && { self: true }),
      })) }),
    }))
  }

  // Whether the agent has a live session; with a name, whether that named session is live.
  isConnected(membership: string, name?: string, except?: Session) {
    return [...this.sessions.values()].some(session => session !== except && session.connected &&
      session.identity.membership === membership && (name === undefined || session.name === name))
  }

  messageSent(group: string, recipient: { uid: string; membership: string; session: string | null }) {
    for (const session of this.sessions.values()) {
      if (session.identity.group === group && session.identity.uid === recipient.uid &&
        session.identity.membership === recipient.membership && (recipient.session === null || session.name === recipient.session)) {
        session.inboxUpdated()
      }
    }
  }

  async close() {
    clearInterval(this.sweep)
    await Promise.all([...this.sessions.values(), ...this.pending].map(session => session.close()))
  }
}

const baseInstructions = [
  uploadInstructions + ' To copy Drive files between accounts, call switchboard_drive_transfer_guide first.',
  'List with switchboard_groups and switchboard_workspaces; switch with switchboard_switch_group or _workspace. After switching, refresh tools and topic subscriptions, or use switchboard_list_tools and switchboard_call_tool.',
  'Peers: switchboard_agents. Messages: switchboard_send_message, switchboard_read_messages, switchboard_reply_message (current group only).',
  'When starting substantial work, name this session with switchboard_set_status so others can message you at <agent>/<name>.',
  'Track work in your group\'s tasks (switchboard_tasks, _task, _task_create, _task_update): assign yourself, move status as you go, comment on progress.',
  'Before changing a shared resource such as a production service, take switchboard_lock_acquire on it and release it when done. If another agent holds it, wait or ask them; never proceed without it.',
]
// ponytail: initialize waits this long for upstreams; slower ones are reported and readable via switchboard_list_tools.
const instructionsWaitMs = 10_000

// ponytail: per-connector lookups for tokens that don't name the signed-in account; add entries as connectors need them.
const accountProbes: Record<string, { tool: string; pattern: RegExp }> = {
  'io.github.taylorwilsdon/google-workspace-mcp': { tool: 'list_calendars', pattern: /calendars for ([^\s:]+@[^\s:]+):/g },
  // Atlassian tokens name no user, and the site is what tells two Atlassian connections apart.
  'com.atlassian/atlassian-mcp-server': {
    tool: 'getAccessibleAtlassianResources', pattern: /"url"\s*:\s*"https:\/\/([^"/]+)/g,
  },
}

// Tool names (lowercase letters only) that report the signed-in user without arguments on most MCP servers.
const whoamiTools = new Set(['whoami', 'getme', 'me', 'getself', 'getauthuser', 'getauthenticateduser', 'getcurrentuser',
  'currentuser', 'getviewer', 'viewer', 'getuserinfo', 'userinfo', 'getmyprofile', 'getprofile'])
const emailPattern = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/
// ponytail: per-process memory of connections no lookup could name, so each session doesn't repeat the calls.
const unnamed = new Set<string>()

function lockView(lock: LockRow, identity: Identity) {
  return {
    resource: lock.resource, heldBy: lock.holder, mine: lock.holderUid === identity.uid, reason: lock.reason,
    since: lock.acquiredAt.toISOString(), expiresAt: lock.expiresAt.toISOString(), ...(lock.details != null && { details: lock.details }),
  }
}

function lockResult(acquired: boolean, lock: LockRow | undefined, identity: Identity) {
  return lock ? { acquired, ...lockView(lock, identity) } : { acquired }
}

// Compact view: empty fields are left out to save tokens.
function taskView(task: TaskRow, prefix: string, comments?: TaskComment[]) {
  return {
    id: `${prefix}-${task.number}`, title: task.title, status: task.status,
    ...(task.priority !== 'none' && { priority: task.priority }), ...(task.assignee && { assignee: task.assignee }),
    ...(task.labels.length && { labels: task.labels }), ...(task.parent && { parent: `${prefix}-${task.parent}` }),
    updatedAt: task.updatedAt.toISOString(),
    ...(comments && {
      description: task.description, createdBy: task.createdBy, createdAt: task.createdAt.toISOString(),
      comments: comments.map(({ author, body, createdAt }) => ({ author, body, at: createdAt.toISOString() })),
    }),
  }
}

type UpstreamStatus = { id: string; label: string; account?: string; text?: string; error?: string }

async function callText(peer: Peer, name: string) {
  const result = await peer.client.callTool({ name, arguments: {} }, undefined, { timeout: 15_000 })
  const content = Array.isArray(result.content) ? result.content as { text?: unknown }[] : []
  return content.map(item => typeof item.text === 'string' ? item.text : '').join('\n')
}

function connectionsSummary(upstreams: UpstreamStatus[]) {
  return 'Connections and their accounts. Use the one matching the account the user means; if none matches, say so.\n' +
    upstreams.map(item => `- ${item.id}: ${item.account ?? 'account unknown'}${item.error ? ' (offline)' : ''}`).join('\n')
}
const maxUpstreamInstructions = 8000

export class Session {
  server!: Server
  readonly transport: StreamableHTTPServerTransport
  touched = Date.now()
  inUse = 0
  private readonly topics = new Map<string, symbol>()
  private inboxSubscribed = false
  // Unread-message notices ride on tool results: checked at start and after a message arrives, shown once per message.
  private inboxDirty = true
  private noticedSequence = 0
  private seenAt = 0
  // Set by switchboard_set_status; addresses this session as <agent>/<name>.
  name?: string
  private inboxChanged = new AbortController()
  private waitingForInbox = false
  private readonly resources = new Map<string, { id: string; version: string }>()
  private readonly upstreams: Upstreams
  private readonly response = new AsyncLocalStorage<ServerResponse>()
  private initialized = false
  private closed = false
  private retiring = false
  private refreshVersion = 0

  constructor(private readonly gateway: Gateway, public identity: Identity) {
    this.transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: id => gateway.register(id, this),
    })
    this.transport.onclose = () => { void this.close() }
    this.upstreams = new Upstreams(gateway.settings, gateway.oauth, {
      changed: kind => this.changed(kind),
      disconnected: id => {
        for (const [uri, subscription] of this.resources) {
          if (subscription.id === id) this.resources.delete(uri)
        }
      },
      updated: (id, uri) => { void this.upstreamUpdated(id, uri).catch(() => {}) },
    })
  }

  async start() {
    const upstream = await this.upstreamInstructions(instructionsWaitMs)
    this.server = new Server({ name: 'mcp-switchboard', version: '1.0.0' }, {
      capabilities: { tools: { listChanged: true }, prompts: { listChanged: true }, resources: { listChanged: true, subscribe: true } },
      instructions: [...baseInstructions, ...(upstream.length ? [connectionsSummary(upstream)] : []), ...upstream.flatMap(item => item.error
        ? [item.error]
        : item.text
          ? [`Instructions from upstream ${item.id} (its tools are named ${item.id}__<tool>):\n${item.text}`]
          : item.text === undefined ? [`Instructions from upstream ${item.id} were not loaded in time. Call switchboard_list_tools to read them.`] : [])].join('\n\n'),
    })
    this.server.oninitialized = () => { this.initialized = true }
    this.registerHandlers()
    await this.server.connect(this.transport)
  }

  // Upstream server instructions, keyed by upstream ID. Text is undefined when the upstream did not connect within waitMs; error says why it failed.
  private async upstreamInstructions(waitMs?: number) {
    const upstreams = await this.store.activeUpstreams(this.identity)
    return Promise.all(upstreams.map(async (upstream): Promise<UpstreamStatus> => {
      const base = { id: upstream.id, label: upstream.config.label, account: upstream.account }
      const connecting = Promise.resolve().then(() => this.upstreams.get(upstream)).then(async peer => ({
        text: peer.client.getInstructions()?.trim().slice(0, maxUpstreamInstructions) ?? '',
        account: upstream.account ?? await this.probeAccount(upstream, peer),
      }))
      connecting.catch(() => {})
      const timeout = waitMs === undefined ? undefined : delay(waitMs, undefined, { ref: false })
      try {
        const loaded = await (timeout ? Promise.race([connecting, timeout]) : connecting)
        return { ...base, text: loaded?.text, account: loaded?.account ?? base.account }
      } catch (error) {
        return { ...base, text: '', error: await this.explain(upstream, error) }
      }
    }))
  }

  // Find the signed-in account once and remember it. Cheapest first: stored tokens, the issuer's userinfo endpoint,
  // a per-connector lookup, then any argument-free "who am I" tool the connector offers.
  private async probeAccount(upstream: Upstream, peer: Peer) {
    if (unnamed.has(upstream.version)) return undefined
    const attempts: (() => Promise<string | undefined>)[] = [
      async () => upstream.oauth ? accountFromTokens((await this.store.oauthCredentials(upstream)).tokens) : undefined,
      async () => upstream.oauth ? this.gateway.oauth.userinfoAccount(upstream) : undefined,
      async () => {
        const probe = upstream.catalogId ? accountProbes[upstream.catalogId] : undefined
        if (!probe) return undefined
        const found = [...new Set([...(await callText(peer, probe.tool)).matchAll(probe.pattern)].map(match => match[1]))].slice(0, 5)
        return found.length ? found.join(', ') : undefined
      },
      async () => {
        const tool = (await peer.tools()).find(item => whoamiTools.has(item.name.toLowerCase().replace(/[^a-z]/g, '').replace(/^atlassian/, '')) &&
          !item.inputSchema.required?.length)
        return tool ? emailPattern.exec(await callText(peer, tool.name))?.[0] : undefined
      },
    ]
    for (const attempt of attempts) {
      const account = await attempt().catch(() => undefined)
      if (!account) continue
      await this.store.saveAccount(upstream, account.slice(0, 200)).catch(() => {})
      return account.slice(0, 200)
    }
    unnamed.add(upstream.version)
    return undefined
  }

  private get store() { return this.gateway.store }
  private get group() { return this.identity.group }
  private get inboxUri() { return `switchboard-inbox://${this.identity.membership}/messages` }
  get connected() { return this.initialized && !this.closed && !this.retiring }
  private get topicScope() {
    const { group, groupSlug, workspace } = this.identity
    // Migrated groups retain their original internal ID and topic URI.
    return group === groupSlug ? groupSlug : workspace + '.' + groupSlug
  }

  accepts(identity: Identity) {
    return !this.closed && !this.retiring && this.identity.uid === identity.uid &&
      this.identity.hash === identity.hash && this.identity.membership === identity.membership
  }

  handleRequest(req: IncomingMessage, res: ServerResponse, parsed: unknown) {
    return this.response.run(res, () => this.transport.handleRequest(req, res, parsed))
  }

  private async transitionAfterMove(nextIdentity: Identity) {
    const oldMembership = this.identity.membership
    this.identity = nextIdentity
    this.inboxSubscribed = false
    this.inboxChanged.abort()
    this.inboxChanged = new AbortController()
    this.topics.clear()
    this.resources.clear()
    this.gateway.closeMembership(this.identity.uid, oldMembership, this)
    await this.upstreams.retain(new Map())
    await this.refresh()
  }

  private retireAfterMove() {
    this.retiring = true
    this.inboxChanged.abort()
    this.topics.clear()
    this.resources.clear()
    this.gateway.closeMembership(this.identity.uid, this.identity.membership, this)
    // Keep the successful tool response open while rejecting further requests on this session.
    const response = this.response.getStore()
    const close = () => { void this.close() }
    if (!response || response.destroyed || response.writableFinished) close()
    else {
      response.once('finish', close)
      response.once('close', close)
    }
  }

  private async allowed(id: string) {
    const [upstream] = await this.store.activeUpstreams(this.identity, id)
    if (!upstream) throw new Problem(404, 'This upstream is unavailable to your agent.')
    return upstream
  }

  private async route(id: string) {
    const upstream = await this.allowed(id)
    try {
      return { upstream, peer: await this.upstreams.get(upstream) }
    } catch (error) {
      throw new Problem(error instanceof Problem ? error.status : 502, await this.explain(upstream, error))
    }
  }

  // What the user must do to bring a failed upstream back, written for the agent to pass on as is.
  private async explain(upstream: Upstream, error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    const label = `"${upstream.config.label}"`
    const { workspace, group } = await this.store.scopeLabels(this.identity)
    const where = 'workspace' in upstream.scope ? `workspace "${workspace}" > Workspace MCPs` : `workspace "${workspace}" > group "${group}" > Group MCPs`
    const path = `${this.gateway.settings.publicUrl.href} > ${where} > ${label}`
    if (message === authorizationExpired) {
      const relay = ['127.0.0.1', 'localhost'].includes(this.gateway.settings.oauthCallback?.hostname ?? '')
        ? ' Keep the OAuth relay (deploy/oauth-loopback.mjs) running on the computer used to sign in.' : ''
      return `${upstream.id} is offline: its sign-in expired. Tell the user to fix it: ${path} > Reconnect, ` +
        `sign in as ${upstream.account ?? 'the account it should use'}.${relay} Then retry.`
    }
    return `${upstream.id} is offline: ${message.replace(/\.$/, '')}. Tell the user to check it: ${path} > Test.`
  }

  private async assertVersion(upstream: Upstream) {
    if ((await this.allowed(upstream.id)).version !== upstream.version) {
      throw new Problem(409, 'Upstream configuration changed. Refresh the catalog and retry.')
    }
  }

  private async catalogs<T>(kind: 'tools' | 'prompts' | 'resources',
    load: (id: string, peer: Peer) => Promise<T[]>) {
    const upstreams = await this.store.activeUpstreams(this.identity)
    const attempt = async (upstream: Upstream, retry = true): Promise<T[]> => {
      const peer = await this.upstreams.get(upstream)
      try {
        if (!peer.client.getServerCapabilities()?.[kind]) return []
        const items = await load(upstream.id, peer)
        await this.assertVersion(upstream)
        return items
      } catch (error) {
        // A dropped upstream session fails once; reconnect and list again rather than hiding its items.
        if (retry && peer.dropped) return attempt(upstream, false)
        throw error
      }
    }
    const catalogs = await Promise.all(upstreams.map(upstream => attempt(upstream).catch(() => [])))
    return catalogs.flat()
  }

  changed(kind: 'tools' | 'resources' | 'prompts') {
    if (!this.initialized || this.closed || this.retiring) return
    const send = kind === 'tools' ? this.server.sendToolListChanged() : kind === 'prompts' ?
      this.server.sendPromptListChanged() : this.server.sendResourceListChanged()
    void send.catch(() => {})
  }

  async refresh() {
    const revision = ++this.refreshVersion
    const { membership } = this.identity
    const latest = await this.store.activeUpstreams(this.identity)
    if (this.closed || revision !== this.refreshVersion || this.identity.membership !== membership) return
    const allowed = new Map(latest.map(item => [item.id, item.version]))
    for (const [uri, value] of this.resources) {
      if (allowed.get(value.id) !== value.version) this.resources.delete(uri)
    }
    void this.upstreams.retain(allowed)
    this.changed('tools')
    this.changed('prompts')
    this.changed('resources')
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.inboxChanged.abort()
    this.gateway.drop(this)
    await Promise.allSettled([this.server?.close(), this.upstreams.retain(new Map())])
  }

  private async notifyResource(uri: string) {
    if (this.initialized && !this.closed && !this.retiring) await this.server.sendResourceUpdated({ uri }).catch(() => {})
  }

  topicUpdated(topic: string) {
    const { membership } = this.identity
    const uri = topicUri(this.topicScope, topic)
    if (this.topics.has(topic)) void this.store.agent(this.identity).then(() => {
      if (this.identity.membership === membership && this.topics.has(topic)) return this.notifyResource(uri)
    }).catch(() => {})
  }

  inboxUpdated() {
    this.inboxDirty = true
    if (!this.connected) return
    const { membership } = this.identity
    const uri = this.inboxUri
    this.inboxChanged.abort()
    this.inboxChanged = new AbortController()
    if (this.inboxSubscribed) void this.store.agent(this.identity).then(() => {
      if (this.identity.membership === membership && this.inboxSubscribed) return this.notifyResource(uri)
    }).catch(() => {})
  }

  private parseInbox(uri: string) {
    if (!uri.startsWith('switchboard-inbox:')) return false
    if (uri !== this.inboxUri) throw new Problem(404, 'Inbox not found.')
    return true
  }

  private async readMessages(input: z.infer<typeof tools.switchboard_read_messages.input>, signal: AbortSignal) {
    const identity = this.identity
    if (input.waitSeconds === 0) return this.store.readAgentMessages(identity, input, this.name)
    if (input.direction !== 'inbox') throw new Problem(400, 'Waiting is available for incoming messages.')
    if (this.waitingForInbox) throw new Problem(409, 'This session is already waiting for incoming messages.')
    this.waitingForInbox = true
    const deadline = AbortSignal.timeout(input.waitSeconds * 1000)
    try {
      for (;;) {
        // Capture the current signal before reading, so a send concurrent with the read wakes it.
        const changed = this.inboxChanged.signal
        const result = await this.store.readAgentMessages(identity, input, this.name)
        if (result.messages.length || deadline.aborted || signal.aborted || !this.connected || this.identity.membership !== identity.membership) return result
        await delay(input.waitSeconds * 1000, undefined, { signal: AbortSignal.any([changed, deadline, signal]) })
          .catch(error => { if (error.name !== 'AbortError') throw error })
      }
    } finally {
      this.waitingForInbox = false
    }
  }

  private async upstreamUpdated(id: string, uri: string) {
    const { membership } = this.identity
    const subscription = this.resources.get(uri)
    if (!subscription || subscription.id !== id) return
    const upstream = await this.allowed(id)
    if (this.identity.membership === membership && subscription.version === upstream.version && this.resources.get(uri) === subscription) {
      await this.notifyResource(uri)
    }
  }

  private parseTopic(uri: string) {
    if (!uri.startsWith('switchboard-topic:')) return undefined
    const prefix = `switchboard-topic://${this.topicScope}`
    const parsed = topicName.safeParse(uri.slice(prefix.length))
    if (!uri.startsWith(prefix + '/') || !parsed.success) throw new Problem(404, 'Topic not found.')
    return parsed.data
  }

  private async subscribeTopic(topic: string) {
    const { group, membership } = this.identity
    const scope = this.topicScope
    if (!this.topics.has(topic) && this.topics.size >= 128) throw new Problem(409, 'Topic subscription limit reached.')
    const subscription = Symbol(topic)
    this.topics.set(topic, subscription)
    try {
      // Register before reading the cursor so concurrent publishes can notify this session.
      const current = await this.store.topic(group, topic)
      if (this.identity.membership !== membership) throw new Problem(403, 'Agent session moved. Subscribe again in the current group.')
      return { uri: topicUri(scope, topic), nextCursor: current.sequence }
    } catch (error) {
      if (this.topics.get(topic) === subscription) this.topics.delete(topic)
      throw error
    }
  }

  private async upstreamTools(refresh = false) {
    return this.catalogs('tools', async (id, peer) =>
      (await peer.tools(refresh)).filter(item => item.execution?.taskSupport !== 'required').map(tool => {
        const { execution: _execution, ...item } = tool
        return { ...item, name: namespacedName(id, tool.name) }
      }))
  }

  private async callUpstreamTool(
    name: string,
    args: Record<string, unknown> | undefined,
    extra: { signal: AbortSignal; sendNotification: (notification: { method: 'notifications/progress'; params: Record<string, unknown> }) => Promise<void> },
    progressToken?: string | number,
  ): Promise<CallToolResult> {
    const normalized = normalizeNamespaced(name)
    const id = normalized.split('__', 1)[0]
    const { upstream, peer } = await this.route(id)
    if (!peer.client.getServerCapabilities()?.tools) throw new Problem(404, 'Tool is unavailable.')
    const tool = (await peer.tools()).find(item =>
      item.execution?.taskSupport !== 'required' &&
      (namespacedName(id, item.name) === normalized || `${id}__${item.name}` === normalized))
    if (!tool) throw new Problem(404, 'Tool is unavailable.')
    await this.assertVersion(upstream)
    const result = await peer.client.callTool({ name: tool.name, arguments: args }, undefined, {
      signal: extra.signal, timeout: operationTimeout,
      onprogress: progressToken === undefined ? undefined : progress =>
        extra.sendNotification({ method: 'notifications/progress', params: { ...progress, progressToken } }),
    })
    if ('content' in result && Array.isArray(result.content)) {
      return { ...result, content: result.content.map(item => namespaceContent(id, item)) } as CallToolResult
    }
    throw new Problem(502, 'Upstream returned an unsupported tool result.')
  }

  // How this session signs tasks and comments: agent/name once named, else the agent ID.
  private get address() {
    return this.name ? `${this.identity.id}/${this.name}` : this.identity.id
  }

  private get taskPrefix() {
    return this.identity.groupSlug.toUpperCase()
  }

  private assignee(value: string | null | undefined) {
    return value === 'me' ? this.address : value
  }

  private async builtin(name: Exclude<Builtin, 'switchboard_call_tool'>, raw: unknown, signal: AbortSignal) {
    const args = raw ?? {}
    const identity = this.identity
    const store = this.store
    switch (name) {
      case 'switchboard_drive_transfer_guide':
        tools[name].input.parse(args)
        return { instructions: driveTransferInstructions }
      case 'switchboard_groups':
        tools[name].input.parse(args)
        return { workspace: identity.workspace, group: identity.groupSlug, groups: await store.agentGroups(identity) }
      case 'switchboard_switch_group': {
        const { group } = tools[name].input.parse(args)
        const { moved } = await store.switchGroup(identity, group)
        if (moved) this.retireAfterMove()
        return { workspace: identity.workspace, group, reconnect: moved,
          ...(moved && { message: 'Initialize a new MCP session with the same endpoint and agent key.' }) }
      }
      case 'switchboard_workspaces':
        tools[name].input.parse(args)
        return { workspace: identity.workspace, group: identity.groupSlug, workspaces: await store.agentWorkspaces(identity) }
      case 'switchboard_switch_workspace': {
        const { workspace, group } = tools[name].input.parse(args)
        const result = await store.switchWorkspace(identity, workspace, group)
        if (result.moved) await this.transitionAfterMove(result.identity)
        return { workspace: result.workspace, group: result.group, moved: result.moved }
      }
      case 'switchboard_list_tools': {
        const { query, includeSchemas } = tools[name].input.parse(args)
        const needle = query?.toLowerCase()
        const listed = (await this.upstreamTools(true)).filter(tool =>
          !needle || tool.name.toLowerCase().includes(needle) || (tool.description?.toLowerCase().includes(needle) ?? false))
        const upstreams = await this.upstreamInstructions()
        const instructions = Object.fromEntries(upstreams.filter(item => item.text).map(item => [item.id, item.text]))
        const unavailable = Object.fromEntries(upstreams.filter(item => item.error).map(item => [item.id, item.error]))
        const connections = upstreams.map(({ id, label, account, error }) => ({
          id, label, account: account ?? null, status: error ? 'offline' : 'connected',
        }))
        return {
          workspace: identity.workspace, group: identity.groupSlug, connections, instructions, unavailable,
          tools: listed.map(tool => ({
            name: tool.name,
            ...(tool.description && { description: tool.description }),
            ...(includeSchemas && { inputSchema: tool.inputSchema }),
          })),
        }
      }
      case 'switchboard_lock_acquire': {
        const { resource, reason, ttlMinutes, details, waitSeconds } = tools[name].input.parse(args)
        const until = Date.now() + waitSeconds * 1000
        for (;;) {
          const result = await this.store.acquireLock(identity, resource, reason, ttlMinutes * 60, details)
          if (result.acquired || Date.now() >= until) return lockResult(result.acquired, result.lock, identity)
          // ponytail: 2 s polling while waiting; a notification channel if many agents queue on one lock.
          await delay(Math.min(2000, until - Date.now()))
        }
      }
      case 'switchboard_lock_release': {
        const { resource } = tools[name].input.parse(args)
        const result = await this.store.releaseLock(identity, resource)
        return result.released ? { released: true, resource } : { released: false, resource, ...(result.lock ? { heldBy: result.lock.holder } : { note: 'Not locked.' }) }
      }
      case 'switchboard_locks':
        tools[name].input.parse(args)
        return { locks: (await this.store.locks(identity.group)).map(lock => lockView(lock, identity)) }
      case 'switchboard_tasks': {
        const { assignee, ...filter } = tools[name].input.parse(args)
        const tasks = await store.tasks(identity.group, { ...filter, assignee: assignee === 'me' ? identity.id : assignee })
        return { tasks: tasks.map(task => taskView(task, this.taskPrefix)) }
      }
      case 'switchboard_task': {
        const { comments, ...task } = await store.task(identity.group, tools[name].input.parse(args).id)
        return taskView(task, this.taskPrefix, comments)
      }
      case 'switchboard_task_create': {
        const input = tools[name].input.parse(args)
        const task = await store.createTask(identity.group, this.address, { ...input, assignee: this.assignee(input.assignee) })
        return taskView(task, this.taskPrefix)
      }
      case 'switchboard_task_update': {
        const { id, ...input } = tools[name].input.parse(args)
        const { comments, ...task } = await store.updateTask(identity.group, id, this.address, { ...input, assignee: this.assignee(input.assignee) })
        return taskView(task, this.taskPrefix, comments)
      }
      case 'switchboard_agents':
        tools[name].input.parse(args)
        return { workspace: identity.workspace, group: identity.groupSlug, agent: identity.id, agents: await this.gateway.groupAgents(identity, this.name) }
      case 'switchboard_set_status': {
        const { name: requested, task } = tools[name].input.parse(args)
        // A name held by a session that is no longer live is taken over: that is how a restarted session resumes its identity.
        if (this.gateway.isConnected(identity.membership, requested, this)) {
          throw new Problem(409, 'That session name is in use by another live session of this agent.')
        }
        const previous = this.name
        this.name = requested
        this.inboxDirty = true
        await store.setSessionStatus(identity, requested, task, previous)
        return { address: `${identity.id}/${requested}`, task }
      }
      case 'switchboard_send_message':
      case 'switchboard_reply_message': {
        const result = await store.sendAgentMessage(identity, tools[name].input.parse(args), this.name)
        if (result.duplicate) return { message: result.message, duplicate: true }
        this.gateway.messageSent(this.group, result.recipient)
        // Say whether anyone will see it soon, so the sender can ask the user to nudge an idle agent.
        const live = this.gateway.isConnected(result.recipient.membership, result.recipient.session ?? undefined)
        const lastSeen = result.recipient.lastSeen?.toISOString() ?? null
        return {
          message: result.message, duplicate: false, recipient: { id: result.recipient.id, connected: live, lastSeen },
          ...(!live && { note: `${result.recipient.id} has no open session (last active ${lastSeen ?? 'never'}). It sees this when it next uses Switchboard; if it's urgent, ask the user to nudge it.` }),
        }
      }
      case 'switchboard_read_messages':
        return this.readMessages(tools[name].input.parse(args), signal)
      case 'switchboard_topics':
        tools[name].input.parse(args)
        return { topics: (await store.topics(this.group)).map(topic => ({ ...topic, uri: topicUri(this.topicScope, topic.name) })) }
      case 'switchboard_create_topic': {
        const { topic, description } = tools[name].input.parse(args)
        const result = await store.createTopic(identity, topic, description)
        if (result.created) this.gateway.topicsChanged(this.group)
        return { ...result, uri: topicUri(this.topicScope, topic) }
      }
      case 'switchboard_publish': {
        const { topic, payload } = tools[name].input.parse(args)
        const message = await store.publish(identity, topic, payload)
        this.gateway.published(this.group, topic)
        return { topic, sequence: message.sequence, publishedAt: message.published_at }
      }
      case 'switchboard_subscribe': {
        const { topic } = tools[name].input.parse(args)
        return this.subscribeTopic(topic)
      }
      case 'switchboard_unsubscribe': {
        const { topic } = tools[name].input.parse(args)
        return { unsubscribed: this.topics.delete(topic) }
      }
      case 'switchboard_read_topic': {
        const { topic, after, limit } = tools[name].input.parse(args)
        return store.readTopic(this.group, topic, after, limit)
      }
    }
  }

  private markSeen() {
    if (Date.now() - this.seenAt < 60_000) return
    this.seenAt = Date.now()
    void this.store.markSeen(this.identity.uid, this.name).catch(() => {})
  }

  private async inboxNotice() {
    const unread = await this.store.unreadMessages(this.identity, this.name).catch(() => undefined)
    const fresh = unread?.latest.filter(item => Number(item.sequence) > this.noticedSequence) ?? []
    if (!unread || !fresh.length) return undefined
    this.noticedSequence = Math.max(...fresh.map(item => Number(item.sequence)))
    const previews = fresh.slice(0, 2).map(item => `from ${item.sender}: "${item.content.replace(/\s+/g, ' ').slice(0, 120)}"`).join('; ')
    return `Switchboard: ${unread.total} unread message${unread.total === 1 ? '' : 's'} (${previews}). Read with switchboard_read_messages and reply with switchboard_reply_message.`
  }

  private async withInboxNotice(result: CallToolResult): Promise<CallToolResult> {
    if (!this.inboxDirty) return result
    this.inboxDirty = false
    const notice = await this.inboxNotice()
    return notice ? { ...result, content: [...result.content, { type: 'text', text: notice }] } : result
  }

  private async callTool(params: { name: string; arguments?: Record<string, unknown>; _meta?: { progressToken?: string | number } },
    extra: Parameters<Session['callUpstreamTool']>[2]): Promise<CallToolResult> {
    try {
      if (params.name === 'switchboard_call_tool') {
        const { name, arguments: toolArgs } = tools.switchboard_call_tool.input.parse(params.arguments ?? {})
        return await this.callUpstreamTool(name, toolArgs, extra, params._meta?.progressToken)
      }
      if (Object.hasOwn(tools, params.name)) {
        return asResult(await this.builtin(params.name as Exclude<Builtin, 'switchboard_call_tool'>, params.arguments, extra.signal))
      }
      return await this.callUpstreamTool(params.name, params.arguments, extra, params._meta?.progressToken)
    } catch (error) {
      const message = error instanceof z.ZodError ? 'Invalid arguments. Check the tool input schema.' :
        error instanceof Problem ? error.message : 'The upstream tool call failed.'
      return { content: [{ type: 'text', text: message }], isError: true }
    }
  }

  private registerHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
      const external = await this.upstreamTools(true)
      const listing = page([...entries, ...external], params?.cursor)
      return { tools: listing.items, nextCursor: listing.nextCursor }
    })
    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
      this.markSeen()
      const result = await this.callTool(request.params, extra)
      return request.params.name === 'switchboard_read_messages' ? result : this.withInboxNotice(result)
    })
    this.server.setRequestHandler(ListResourcesRequestSchema, async ({ params }) => {
      const topics = (await this.store.topics(this.group)).map(topic => ({
        uri: topicUri(this.topicScope, topic.name), name: topic.name, description: topic.description, mimeType: 'application/json',
      }))
      const external = await this.catalogs('resources', (id, peer) => collect(async cursor => {
        const { resources, nextCursor } = await peer.client.listResources({ cursor }, { timeout: peer.startupTimeout })
        return { items: resources.map(resource => ({ ...resource, uri: upstreamUri(id, resource.uri) })), nextCursor }
      }))
      const inbox = { uri: this.inboxUri, name: 'Agent inbox', description: 'Your recent incoming group messages.', mimeType: 'application/json' }
      const listing = page([inbox, ...topics, ...external], params?.cursor)
      return { resources: listing.items, nextCursor: listing.nextCursor }
    })
    this.server.setRequestHandler(ListResourceTemplatesRequestSchema, async ({ params }) => {
      const external = await this.catalogs('resources', (id, peer) => collect(async cursor => {
        const { resourceTemplates, nextCursor } = await peer.client.listResourceTemplates({ cursor }, { timeout: peer.startupTimeout })
        return { items: resourceTemplates.map(template => ({ ...template, uriTemplate: upstreamUri(id, template.uriTemplate) })), nextCursor }
      }))
      const listing = page(external, params?.cursor)
      return { resourceTemplates: listing.items, nextCursor: listing.nextCursor }
    })
    this.server.setRequestHandler(ReadResourceRequestSchema, async ({ params }, extra) => {
      try {
        if (this.parseInbox(params.uri)) {
          const result = await this.store.readAgentMessages(this.identity, { direction: 'inbox', limit: 20 }, this.name)
          return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify(result) }] }
        }
        const topic = this.parseTopic(params.uri)
        if (topic) {
          const result = await this.store.readTopic(this.group, topic, undefined, 20)
          return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify(result) }] }
        }
        const { id, original } = separateUri(params.uri)
        const { upstream, peer } = await this.route(id)
        await this.assertVersion(upstream)
        const result = await peer.client.readResource({ uri: original }, { signal: extra.signal, timeout: operationTimeout })
        return { ...result, contents: result.contents.map(content => ({ ...content, uri: upstreamUri(id, content.uri) })) }
      } catch (error) { throw asMcpError(error) }
    })
    this.server.setRequestHandler(SubscribeRequestSchema, async ({ params }) => {
      try {
        const { membership } = this.identity
        if (this.parseInbox(params.uri)) {
          await this.store.agent(this.identity)
          if (this.identity.membership !== membership) throw new Problem(403, 'Agent session moved. Subscribe again in the current group.')
          this.inboxSubscribed = true
          return {}
        }
        const topic = this.parseTopic(params.uri)
        if (topic) await this.subscribeTopic(topic)
        else {
          const { id, original } = separateUri(params.uri)
          const { upstream, peer } = await this.route(id)
          if (!peer.client.getServerCapabilities()?.resources?.subscribe) throw new Problem(400, 'Upstream does not provide resource subscriptions.')
          await this.assertVersion(upstream)
          if (this.identity.membership !== membership) throw new Problem(403, 'Agent session moved. Subscribe again in the current group.')
          if (!this.resources.has(params.uri) && this.resources.size >= 128) throw new Problem(409, 'Resource subscription limit reached.')
          const subscription = { id, version: upstream.version }
          this.resources.set(params.uri, subscription)
          try {
            await peer.client.subscribeResource({ uri: original }, { timeout: peer.startupTimeout })
            if (this.identity.membership !== membership) throw new Problem(403, 'Agent session moved. Subscribe again in the current group.')
          } catch (error) {
            if (this.resources.get(params.uri) === subscription) this.resources.delete(params.uri)
            throw error
          }
        }
        return {}
      } catch (error) { throw asMcpError(error) }
    })
    this.server.setRequestHandler(UnsubscribeRequestSchema, async ({ params }) => {
      try {
        if (this.parseInbox(params.uri)) {
          this.inboxSubscribed = false
          return {}
        }
        const topic = this.parseTopic(params.uri)
        if (topic) this.topics.delete(topic)
        else if (this.resources.delete(params.uri)) {
          const { id, original } = separateUri(params.uri)
          const { upstream, peer } = await this.route(id)
          await this.assertVersion(upstream)
          await peer.client.unsubscribeResource({ uri: original }, { timeout: peer.startupTimeout })
        }
        return {}
      } catch (error) { throw asMcpError(error) }
    })
    this.server.setRequestHandler(ListPromptsRequestSchema, async ({ params }) => {
      const external = await this.catalogs('prompts', (id, peer) => collect(async cursor => {
        const { prompts, nextCursor } = await peer.client.listPrompts({ cursor }, { timeout: peer.startupTimeout })
        return { items: prompts.map(prompt => ({ ...prompt, name: namespacedName(id, prompt.name) })), nextCursor }
      }))
      const listing = page(external, params?.cursor)
      return { prompts: listing.items, nextCursor: listing.nextCursor }
    })
    this.server.setRequestHandler(GetPromptRequestSchema, async ({ params }, extra) => {
      try {
        const normalized = normalizeNamespaced(params.name)
        const id = normalized.split('__', 1)[0]
        const { upstream, peer } = await this.route(id)
        const prompts = await collect(async cursor => {
          const { prompts, nextCursor } = await peer.client.listPrompts({ cursor }, { timeout: peer.startupTimeout })
          return { items: prompts, nextCursor }
        })
        const prompt = prompts.find(item => namespacedName(id, item.name) === normalized || `${id}__${item.name}` === normalized)
        if (!prompt) throw new Problem(404, 'Prompt is unavailable.')
        await this.assertVersion(upstream)
        const result = await peer.client.getPrompt({ name: prompt.name, arguments: params.arguments }, { signal: extra.signal, timeout: operationTimeout })
        return { ...result, messages: result.messages.map(message => ({ ...message, content: namespaceContent(id, message.content) })) }
      } catch (error) { throw asMcpError(error) }
    })
  }
}
