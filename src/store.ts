import { randomUUID } from 'node:crypto'
import pg from 'pg'
import type { PoolClient } from 'pg'
import { agentKey, digest, Problem, seal, unseal } from './domain.js'
import type { Settings, TaskFields, TaskUpdate, UpstreamInput } from './domain.js'
import type { OAuthCredentials } from './oauth.js'

const schema = `
CREATE TABLE IF NOT EXISTS dashboard_admin (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  email text NOT NULL,
  salt bytea NOT NULL CHECK (octet_length(salt) = 16),
  verifier bytea NOT NULL CHECK (octet_length(verifier) = 32),
  version uuid NOT NULL DEFAULT gen_random_uuid()
);
CREATE TABLE IF NOT EXISTS groups (
  id text PRIMARY KEY,
  label text NOT NULL
);
CREATE TABLE IF NOT EXISTS upstreams (
  group_id text REFERENCES groups(id) ON DELETE CASCADE,
  id text,
  label text NOT NULL,
  transport text NOT NULL CHECK (transport IN ('http', 'sse', 'stdio')),
  enabled boolean NOT NULL,
  settings text NOT NULL,
  PRIMARY KEY (group_id, id)
);
CREATE TABLE IF NOT EXISTS agents (
  group_id text REFERENCES groups(id) ON DELETE CASCADE,
  id text,
  label text NOT NULL,
  token_hash text UNIQUE NOT NULL,
  PRIMARY KEY (group_id, id)
);
CREATE TABLE IF NOT EXISTS topics (
  group_id text REFERENCES groups(id) ON DELETE CASCADE,
  name text,
  description text NOT NULL,
  sequence bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, name)
);
CREATE TABLE IF NOT EXISTS messages (
  group_id text,
  topic text,
  sequence bigint,
  publisher text NOT NULL,
  payload text NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, topic, sequence),
  FOREIGN KEY (group_id, topic) REFERENCES topics(group_id, name) ON DELETE CASCADE
);
`

const workspaceSchema = `
CREATE TABLE IF NOT EXISTS workspaces (
  id text PRIMARY KEY,
  label text NOT NULL
);
ALTER TABLE groups ADD COLUMN IF NOT EXISTS workspace_id text REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE groups ADD COLUMN IF NOT EXISTS slug text;
INSERT INTO workspaces(id,label)
  SELECT id,label FROM groups WHERE workspace_id IS NULL ON CONFLICT DO NOTHING;
UPDATE groups SET workspace_id=id,slug=id,label='Default' WHERE workspace_id IS NULL;
ALTER TABLE groups ALTER COLUMN workspace_id SET NOT NULL, ALTER COLUMN slug SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS groups_workspace_slug ON groups(workspace_id,slug);
CREATE TABLE IF NOT EXISTS workspace_upstreams (
  workspace_id text REFERENCES workspaces(id) ON DELETE CASCADE,
  id text,
  label text NOT NULL,
  transport text NOT NULL CHECK (transport IN ('http', 'sse', 'stdio')),
  enabled boolean NOT NULL,
  settings text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
`

const oauthSchema = `
ALTER TABLE upstreams ADD COLUMN IF NOT EXISTS oauth text;
ALTER TABLE workspace_upstreams ADD COLUMN IF NOT EXISTS oauth text;
ALTER TABLE upstreams ADD COLUMN IF NOT EXISTS account text;
ALTER TABLE workspace_upstreams ADD COLUMN IF NOT EXISTS account text;
`

const agentMovesSchema = `
ALTER TABLE agents ADD COLUMN IF NOT EXISTS uid uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE agents ADD COLUMN IF NOT EXISTS membership uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX IF NOT EXISTS agents_uid ON agents(uid);
CREATE TABLE IF NOT EXISTS agent_group_access (
  agent_uid uuid REFERENCES agents(uid) ON DELETE CASCADE,
  group_id text REFERENCES groups(id) ON DELETE CASCADE,
  PRIMARY KEY (agent_uid, group_id)
);
CREATE INDEX IF NOT EXISTS agent_group_access_group ON agent_group_access(group_id);
CREATE TABLE IF NOT EXISTS workspace_moves (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_uid uuid UNIQUE NOT NULL REFERENCES agents(uid) ON DELETE CASCADE,
  source_membership uuid NOT NULL,
  source_workspace text NOT NULL,
  source_group text NOT NULL,
  target_workspace text NOT NULL,
  target_group text NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'cancelled')),
  requested_at timestamptz NOT NULL DEFAULT now()
);
`

// Profiles were removed: every agent sees all enabled connections of its group and workspace.
// Dropping the columns also drops their CHECK and foreign-key constraints.
const dropProfilesSchema = `
ALTER TABLE agents DROP COLUMN IF EXISTS active, DROP COLUMN IF EXISTS allowed;
ALTER TABLE agent_group_access DROP COLUMN IF EXISTS active, DROP COLUMN IF EXISTS allowed;
DROP TABLE IF EXISTS profiles;
`

// One holder per resource per group. A lock past expires_at is free; rows are overwritten, not swept.
const locksSchema = `
CREATE TABLE IF NOT EXISTS locks (
  group_id text NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  resource text NOT NULL,
  holder_uid uuid NOT NULL,
  holder text NOT NULL,
  reason text NOT NULL,
  details jsonb,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (group_id, resource)
);
`

// Linear-style tasks, numbered per group. Status and priority values are checked by taskFields in domain.ts.
const tasksSchema = `
CREATE TABLE IF NOT EXISTS tasks (
  group_id text NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  number integer NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'todo',
  priority text NOT NULL DEFAULT 'none',
  assignee text,
  labels text[] NOT NULL DEFAULT '{}',
  parent integer,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, number)
);
CREATE TABLE IF NOT EXISTS task_comments (
  group_id text NOT NULL,
  number integer NOT NULL,
  author text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (group_id, number) REFERENCES tasks(group_id, number) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS task_comments_task ON task_comments(group_id, number, created_at);
`

const agentMessagesSchema = `
CREATE TABLE IF NOT EXISTS agent_messages (
  group_id text NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  sequence bigint NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  sender_uid uuid NOT NULL,
  recipient_uid uuid NOT NULL,
  sender text NOT NULL,
  recipient text NOT NULL,
  content text NOT NULL,
  idempotency_key text NOT NULL,
  thread uuid,
  reply_to uuid,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, sequence),
  UNIQUE (group_id, id),
  UNIQUE (group_id, sender_uid, idempotency_key)
);
CREATE INDEX IF NOT EXISTS agent_messages_inbox ON agent_messages(group_id,recipient_uid,sequence);
CREATE INDEX IF NOT EXISTS agent_messages_outbox ON agent_messages(group_id,sender_uid,sequence);
ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS read_at timestamptz;
CREATE INDEX IF NOT EXISTS agent_messages_unread ON agent_messages(recipient_uid,sequence) WHERE read_at IS NULL;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS sender_session text;
ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS recipient_session text;
CREATE TABLE IF NOT EXISTS agent_sessions (
  agent_uid uuid REFERENCES agents(uid) ON DELETE CASCADE,
  name text,
  task text NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_uid, name)
);
`

type Named = { id: string; label: string }
type Agent = Named
export type Identity = {
  group: string; groupSlug: string; workspace: string; id: string; hash: string; uid: string; membership: string
}
type StoredUpstream = Named & { transport: UpstreamInput['transport']; enabled: boolean; settings: string; oauth: string | null; account?: string | null }
export type UpstreamScope = { group: string } | { workspace: string }
export type Upstream = {
  id: string; sourceId: string; scope: UpstreamScope; version: string; config: UpstreamInput; catalogId?: string; oauth: boolean
  account?: string
}
type RemoteSecrets = { url: string; headers: Record<string, string>; catalogId?: string }
type CatalogSettings = { catalogId: string; credentials?: OAuthCredentials; expectedVersion?: string; account?: string }
type Topic = { name: string; description: string; sequence: string }
type Message = { sequence: string; publisher: string; payload: unknown; published_at: Date }
type AgentMessage = {
  id: string; sequence: string; sender: string; recipient: string; content: string; thread: string; replyTo: string | null; sentAt: Date
}
type AgentMessageInput = { content: string; idempotencyKey: string } & ({ to: string } | { replyTo: string })
type AgentMessageRead = {
  direction: 'inbox' | 'outbox' | 'all'; after?: string; thread?: string; limit: number; everySession?: boolean
}
// A session name is optional; messages to a named session are hidden from the agent's other sessions.
const visibleTo = (param: number) => `(recipient_session IS NULL OR recipient_session=$${param}::text)`
const address = (column: string) => `${column} || COALESCE('/' || ${column}_session, '')`
const agentMessageFields = `id, sequence, ${address('sender')} AS sender, ${address('recipient')} AS recipient, content, COALESCE(thread,id) AS thread, reply_to AS "replyTo", sent_at AS "sentAt"`
const agentFields = 'id, label'
const identityMatch = 'uid=$1 AND membership=$2 AND token_hash=$3'
const taskColumns = 'number, title, description, status, priority, assignee, labels, parent, created_by AS "createdBy", created_at AS "createdAt", updated_at AS "updatedAt"'
export type TaskRow = {
  number: number; title: string; description: string; status: string; priority: string; assignee: string | null
  labels: string[]; parent: number | null; createdBy: string; createdAt: Date; updatedAt: Date
}
export type TaskComment = { author: string; body: string; createdAt: Date }
export type TaskFilter = { status?: string; assignee?: string; label?: string; query?: string; limit?: number }
const lockFields = 'resource, holder, holder_uid AS "holderUid", reason, details, acquired_at AS "acquiredAt", expires_at AS "expiresAt"'
export type LockRow = {
  resource: string; holder: string; holderUid: string; reason: string; details: unknown; acquiredAt: Date; expiresAt: Date
}

function resolveNamed<T extends Named>(rows: T[], query: string, kind: string) {
  const exact = rows.find(row => row.id === query)
  if (exact) return exact
  const lowered = query.toLowerCase()
  const matches = rows.filter(row => row.label.toLowerCase() === lowered)
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) throw new Problem(409, `Multiple ${kind}s share that name. Specify the ${kind} ID.`)
  return undefined
}

function identityValues(identity: Identity) {
  return [identity.uid, identity.membership, identity.hash]
}

function upstreamTable(scope: UpstreamScope) {
  return 'workspace' in scope ?
    { table: 'workspace_upstreams', column: 'workspace_id', owner: scope.workspace } :
    { table: 'upstreams', column: 'group_id', owner: scope.group }
}

function upstreamSecretScope(scope: UpstreamScope, id: string) {
  return 'workspace' in scope ? `workspace-upstream:${scope.workspace}/${id}` : `upstream:${scope.group}/${id}`
}

function requireRow<T>(row: T | undefined, message: string): T {
  if (!row) throw new Problem(404, message)
  return row
}

export class Store {
  readonly pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL || undefined,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    max: 12,
  })

  constructor(private readonly settings: Settings) {
    this.pool.on('error', () => console.error('An idle PostgreSQL connection closed unexpectedly.'))
  }

  async transaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect()
    let broken = false
    try {
      await db.query('BEGIN')
      const result = await work(db)
      await db.query('COMMIT')
      return result
    } catch (error) {
      await db.query('ROLLBACK').catch(() => { broken = true })
      throw error
    } finally {
      db.release(broken)
    }
  }

  async migrate() {
    await this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(817205430)')
      await db.query(schema)
      await db.query(workspaceSchema)
      await db.query(oauthSchema)
      await db.query(agentMovesSchema)
      await db.query(dropProfilesSchema)
      await db.query(agentMessagesSchema)
      await db.query(locksSchema)
      await db.query(tasksSchema)
    })
  }

  async adminLoginMetadata() {
    const { rows } = await this.pool.query<{ email: string; version: string }>(
      'SELECT email,version FROM dashboard_admin')
    return rows[0]
  }

  async adminLogin() {
    const { rows } = await this.pool.query<{ email: string; salt: Buffer; verifier: Buffer; version: string }>(
      'SELECT email,salt,verifier,version FROM dashboard_admin')
    return rows[0]
  }

  async saveAdminLogin(email: string, salt: Buffer, verifier: Buffer) {
    const { rows } = await this.pool.query<{ version: string }>(`
      INSERT INTO dashboard_admin(email,salt,verifier) VALUES ($1,$2,$3)
      ON CONFLICT (singleton) DO UPDATE SET email=EXCLUDED.email,salt=EXCLUDED.salt,
        verifier=EXCLUDED.verifier,version=EXCLUDED.version
      RETURNING version`, [email, salt, verifier])
    return rows[0].version
  }

  async workspaces() {
    return (await this.pool.query<Named>('SELECT * FROM workspaces ORDER BY id')).rows
  }

  async saveWorkspace(id: string, label: string, create: boolean) {
    const query = create ? 'INSERT INTO workspaces(id,label) VALUES ($1,$2) RETURNING *' :
      'UPDATE workspaces SET label=$2 WHERE id=$1 RETURNING *'
    return requireRow((await this.pool.query<Named>(query, [id, label])).rows[0], 'Workspace not found.')
  }

  async workspace(id: string) {
    const result = requireRow((await this.pool.query<Named>('SELECT * FROM workspaces WHERE id=$1', [id])).rows[0], 'Workspace not found.')
    const [groups, upstreams] = await Promise.all([
      this.pool.query<Named>('SELECT slug AS id,label FROM groups WHERE workspace_id=$1 ORDER BY slug', [id]),
      this.pool.query<StoredUpstream>('SELECT * FROM workspace_upstreams WHERE workspace_id=$1 ORDER BY id', [id]),
    ])
    return { ...result, groups: groups.rows, upstreams: upstreams.rows.map(row => this.publicUpstream(row, { workspace: id })) }
  }

  async deleteWorkspace(id: string) {
    if (!(await this.pool.query('DELETE FROM workspaces WHERE id=$1', [id])).rowCount) {
      throw new Problem(404, 'Workspace not found.')
    }
  }

  async saveGroup(workspace: string, id: string, label: string, create: boolean) {
    const query = create ? 'INSERT INTO groups(workspace_id,slug,label,id) VALUES ($1,$2,$3,$4) RETURNING slug AS id,label' :
      'UPDATE groups SET label=$3 WHERE workspace_id=$1 AND slug=$2 RETURNING slug AS id,label'
    const values = create ? [workspace, id, label, randomUUID()] : [workspace, id, label]
    return requireRow((await this.pool.query<Named>(query, values)).rows[0], 'Group not found.')
  }

  async groupKey(workspace: string, slug: string) {
    const { rows } = await this.pool.query<{ id: string }>('SELECT id FROM groups WHERE workspace_id=$1 AND slug=$2', [workspace, slug])
    return requireRow(rows[0], 'Group not found.').id
  }

  async deleteGroup(group: string) {
    if (!(await this.pool.query('DELETE FROM groups WHERE id=$1', [group])).rowCount) {
      throw new Problem(404, 'Group not found.')
    }
  }

  private async lockGroup(db: PoolClient, group: string) {
    requireRow((await db.query('SELECT id FROM groups WHERE id = $1 FOR UPDATE', [group])).rows[0], 'Group not found.')
  }

  private async lockUpstreamOwner(db: PoolClient, scope: UpstreamScope) {
    if ('group' in scope) return this.lockGroup(db, scope.group)
    const { rows } = await db.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [scope.workspace])
    requireRow(rows[0], 'Workspace not found.')
  }

  async group(group: string) {
    const result = requireRow((await this.pool.query<Named>('SELECT slug AS id,label FROM groups WHERE id=$1', [group])).rows[0], 'Group not found.')
    const [upstreams, agents, topics, locks, tasks] = await Promise.all([
      this.pool.query<StoredUpstream>('SELECT * FROM upstreams WHERE group_id = $1 ORDER BY id', [group]),
      this.pool.query<Agent>(`SELECT ${agentFields} FROM agents WHERE group_id = $1 ORDER BY id`, [group]),
      this.topics(group),
      this.locks(group),
      this.tasks(group, { status: 'all', limit: 500 }),
    ])
    return { ...result, upstreams: upstreams.rows.map(row => this.publicUpstream(row, { group })), agents: agents.rows, topics, locks, tasks }
  }

  private upstream(row: StoredUpstream, scope: UpstreamScope): Upstream {
    const stored = unseal<RemoteSecrets & { command: string }>(row.settings, this.settings.encryptionKey, upstreamSecretScope(scope, row.id))
    const base = { label: row.label, enabled: row.enabled }
    const config = row.transport === 'stdio' ? { ...base, transport: row.transport, command: stored.command } :
      { ...base, transport: row.transport, url: stored.url, headers: stored.headers }
    return {
      id: 'workspace' in scope ? 'ws_' + row.id : row.id, sourceId: row.id, scope,
      version: row.settings, config, catalogId: stored.catalogId, oauth: row.oauth !== null,
      ...(row.account && { account: row.account }),
    }
  }

  private publicUpstream(row: StoredUpstream, scope: UpstreamScope) {
    const { config, catalogId, oauth, account } = this.upstream(row, scope)
    const { label, enabled, transport } = config
    const base = { id: row.id, label, enabled, transport }
    return config.transport === 'stdio' ? { ...base, command: config.command } :
      { ...base, url: config.url, headerNames: Object.keys(config.headers ?? {}), catalogId, oauth, account }
  }

  async getUpstream(scope: UpstreamScope, id: string) {
    const { table, column, owner } = upstreamTable(scope)
    const { rows } = await this.pool.query<StoredUpstream>(`SELECT * FROM ${table} WHERE ${column}=$1 AND id=$2`, [owner, id])
    return this.upstream(requireRow(rows[0], 'Upstream not found.'), scope)
  }

  async saveUpstream(scope: UpstreamScope, id: string, input: UpstreamInput, create: boolean, catalog?: CatalogSettings) {
    const { table, column, owner } = upstreamTable(scope)
    return this.transaction(async db => {
      await this.lockUpstreamOwner(db, scope)
      const old = create ? undefined : requireRow((await db.query<StoredUpstream>(
        `SELECT * FROM ${table} WHERE ${column}=$1 AND id=$2`, [owner, id])).rows[0], 'Upstream not found.')
      if (catalog?.expectedVersion && old?.settings !== catalog.expectedVersion) {
        throw new Problem(409, 'Connection settings changed. Start authorization again.')
      }
      const previous = old && this.upstream(old, scope)
      let config: { command: string } | RemoteSecrets
      let oauth: string | null = null
      let account: string | null = null
      if (input.transport === 'stdio') {
        if (!Object.hasOwn(this.settings.commands, input.command)) throw new Problem(400, 'Unknown stdio command alias.')
        config = { command: input.command }
      } else {
        const oldConfig = previous?.config
        const sameEndpoint = oldConfig?.transport === input.transport && oldConfig.url === input.url
        config = {
          url: input.url,
          headers: input.headers ?? (sameEndpoint ? oldConfig.headers ?? {} : {}),
          catalogId: catalog?.catalogId ?? (sameEndpoint ? previous?.catalogId : undefined),
        }
        if (catalog?.credentials) {
          oauth = seal(catalog.credentials, this.settings.encryptionKey, 'oauth:' + upstreamSecretScope(scope, id))
          account = catalog.credentials.account ?? null
        } else if (sameEndpoint && input.headers === undefined) {
          oauth = old?.oauth ?? null
          account = old?.account ?? null
        }
        // Token connectors can't name their account, so the person setting them up does.
        if (catalog?.account) account = catalog.account
      }
      const encrypted = seal(config, this.settings.encryptionKey, upstreamSecretScope(scope, id))
      const values = [owner, id, input.label, input.transport, input.enabled, encrypted, oauth, account]
      const query = create ?
        `INSERT INTO ${table}(${column},id,label,transport,enabled,settings,oauth,account) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *` :
        `UPDATE ${table} SET label=$3, transport=$4, enabled=$5, settings=$6, oauth=$7, account=$8 WHERE ${column}=$1 AND id=$2 RETURNING *`
      return this.publicUpstream(requireRow((await db.query<StoredUpstream>(query, values)).rows[0], 'Upstream not found.'), scope)
    })
  }

  // Record the signed-in account for a connection whose tokens don't name it.
  async saveAccount(upstream: Upstream, account: string) {
    const { scope, sourceId, version } = upstream
    const { table, column, owner } = upstreamTable(scope)
    await this.pool.query(`UPDATE ${table} SET account=$4 WHERE ${column}=$1 AND id=$2 AND settings=$3`, [owner, sourceId, version, account])
  }

  async oauthCredentials(upstream: Upstream) {
    const { scope, sourceId, version } = upstream
    const { table, column, owner } = upstreamTable(scope)
    const { rows } = await this.pool.query<{ oauth: string }>(
      `SELECT oauth FROM ${table} WHERE ${column}=$1 AND id=$2 AND settings=$3 AND oauth IS NOT NULL`, [owner, sourceId, version])
    const { oauth } = requireRow(rows[0], 'Connection credentials changed. Refresh the connector.')
    return unseal<OAuthCredentials>(oauth, this.settings.encryptionKey, 'oauth:' + upstreamSecretScope(scope, sourceId))
  }

  async refreshOAuthCredentials(upstream: Upstream, credentials: OAuthCredentials) {
    const { scope, sourceId, version } = upstream
    const { table, column, owner } = upstreamTable(scope)
    const oauth = seal(credentials, this.settings.encryptionKey, 'oauth:' + upstreamSecretScope(scope, sourceId))
    if (!(await this.pool.query(`UPDATE ${table} SET oauth=$4, account=COALESCE($5, account) WHERE ${column}=$1 AND id=$2 AND settings=$3`,
      [owner, sourceId, version, oauth, credentials.account ?? null])).rowCount) {
      throw new Problem(409, 'Connection credentials changed. Refresh the connector.')
    }
  }

  async deleteUpstream(scope: UpstreamScope, id: string) {
    const { table, column, owner } = upstreamTable(scope)
    await this.transaction(async db => {
      await this.lockUpstreamOwner(db, scope)
      if (!(await db.query(`DELETE FROM ${table} WHERE ${column}=$1 AND id=$2`, [owner, id])).rowCount) {
        throw new Problem(404, 'Upstream not found.')
      }
    })
  }

  async saveAgent(group: string, id: string, input: { label: string }, create: boolean) {
    return this.transaction(async db => {
      await this.lockGroup(db, group)
      if (!create) {
        return requireRow((await db.query<Agent>(
          `UPDATE agents SET label=$3 WHERE group_id=$1 AND id=$2 RETURNING ${agentFields}`, [group, id, input.label])).rows[0], 'Agent not found.')
      }
      const token = agentKey()
      const { rows } = await db.query<Agent>(
        `INSERT INTO agents(group_id,id,label,token_hash) VALUES ($1,$2,$3,$4) RETURNING ${agentFields}`,
        [group, id, input.label, digest(token)])
      return { ...rows[0], token }
    })
  }

  async deleteAgent(group: string, id: string) {
    if (!(await this.pool.query('DELETE FROM agents WHERE group_id=$1 AND id=$2', [group, id])).rowCount) {
      throw new Problem(404, 'Agent not found.')
    }
  }

  async rotateAgent(group: string, id: string) {
    const token = agentKey()
    const { rows } = await this.pool.query<Agent>(
      `UPDATE agents SET token_hash=$3 WHERE group_id=$1 AND id=$2 RETURNING ${agentFields}`, [group, id, digest(token)])
    return { ...requireRow(rows[0], 'Agent not found.'), token }
  }

  async identify(token: string): Promise<Identity | undefined> {
    const hash = digest(token)
    const { rows } = await this.pool.query<Omit<Identity, 'hash'>>(
      `SELECT a.id,a.uid,a.membership,g.id AS "group",g.slug AS "groupSlug",g.workspace_id AS workspace
       FROM agents a JOIN groups g ON g.id=a.group_id WHERE a.token_hash=$1`, [hash])
    return rows[0] && { ...rows[0], hash }
  }

  async agent(identity: Identity, lock?: PoolClient) {
    const { rows } = await (lock ?? this.pool).query<Agent>(
      `SELECT ${agentFields} FROM agents WHERE ${identityMatch}${lock ? ' FOR UPDATE' : ''}`, identityValues(identity))
    if (!rows[0]) throw new Problem(403, 'Agent session is no longer valid. Reconnect to Switchboard.')
    return rows[0]
  }

  async groupAgents(identity: Identity) {
    return this.transaction(async db => {
      await this.agent(identity, db)
      return (await db.query<Named & { uid: string; membership: string; lastSeen: Date | null
        sessions: { name: string; task: string; lastSeen: string }[] }>(`
        SELECT id,label,uid,membership,last_seen_at AS "lastSeen",
          (SELECT COALESCE(jsonb_agg(jsonb_build_object('name',s.name,'task',s.task,'lastSeen',s.last_seen_at) ORDER BY s.name), '[]')
           FROM agent_sessions s WHERE s.agent_uid=agents.uid AND s.last_seen_at > now() - interval '24 hours') AS sessions
        FROM agents WHERE group_id=$1 ORDER BY id`, [identity.group])).rows
    })
  }

  // Names a session of this agent. The gateway checks that no other live session holds the name, since it knows who is live.
  async setSessionStatus(identity: Identity, name: string, task: string, previous?: string) {
    await this.transaction(async db => {
      await this.agent(identity, db)
      if (previous && previous !== name) {
        await db.query('DELETE FROM agent_sessions WHERE agent_uid=$1 AND name=$2', [identity.uid, previous])
      }
      await db.query(`INSERT INTO agent_sessions(agent_uid,name,task) VALUES ($1,$2,$3)
        ON CONFLICT (agent_uid,name) DO UPDATE SET task=EXCLUDED.task, last_seen_at=now()`, [identity.uid, name, task])
    })
  }

  async sendAgentMessage(identity: Identity, input: AgentMessageInput, session?: string) {
    const { group, uid, id } = identity
    const { content, idempotencyKey } = input
    const replyTo = 'replyTo' in input ? input.replyTo.toLowerCase() : null
    const [toAgent, toSession = null] = 'to' in input ? input.to.split('/') : [null]
    return this.transaction(async db => {
      // Serialize sends in this group so a cursor cannot skip a message that commits later.
      await this.lockGroup(db, group)
      await this.agent(identity, db)
      const { rows: [existing] } = await db.query<AgentMessage>(`
        SELECT ${agentMessageFields} FROM agent_messages WHERE group_id=$1 AND sender_uid=$2 AND idempotency_key=$3`,
      [group, uid, idempotencyKey])
      if (existing) {
        if (existing.content !== content || existing.replyTo !== replyTo || ('to' in input && existing.recipient !== input.to)) {
          throw new Problem(409, 'This idempotency key already belongs to a different message.')
        }
        return { message: existing, duplicate: true as const }
      }

      let thread: string | null = null
      let recipientUid: string | null = null
      let recipientSession = toSession
      if (replyTo !== null) {
        // Replies go back to the counterpart session of the parent, not just its agent.
        const { rows: [parent] } = await db.query<{ thread: string; peer: string; peerSession: string | null }>(`
          SELECT COALESCE(thread,id) AS thread, CASE WHEN sender_uid=$2 THEN recipient_uid ELSE sender_uid END AS peer,
            CASE WHEN sender_uid=$2 THEN recipient_session ELSE sender_session END AS "peerSession"
          FROM agent_messages WHERE group_id=$1 AND (sender_uid=$2 OR recipient_uid=$2) AND id=$3`,
        [group, uid, replyTo])
        if (!parent) throw new Problem(404, 'Message not found in your group conversations.')
        thread = parent.thread
        recipientUid = parent.peer
        recipientSession = parent.peerSession
      }
      const { rows: [recipient] } = await db.query<{ agent: string; id: string; uid: string; membership: string; lastSeen: Date | null }>(`
        SELECT a.id AS agent, a.id || COALESCE('/' || $5::text, '') AS id, a.uid, a.membership,
          CASE WHEN $5::text IS NULL THEN a.last_seen_at ELSE s.last_seen_at END AS "lastSeen"
        FROM agents a LEFT JOIN agent_sessions s ON s.agent_uid=a.uid AND s.name=$5::text
        WHERE a.group_id=$1 AND a.uid<>$2 AND ($3::text IS NULL OR a.id=$3) AND ($4::uuid IS NULL OR a.uid=$4) FOR KEY SHARE OF a`,
      [group, uid, toAgent, recipientUid, recipientSession])
      if (!recipient) throw new Problem(404, 'That agent is unavailable in your group.')
      const { rows: [message] } = await db.query<AgentMessage>(`
        INSERT INTO agent_messages(group_id,sender_uid,recipient_uid,sender,recipient,content,idempotency_key,thread,reply_to,sequence,
          sender_session,recipient_session)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,(SELECT COALESCE(MAX(sequence),0)+1 FROM agent_messages WHERE group_id=$1),$10,$11)
        RETURNING ${agentMessageFields}`,
      [group, uid, recipient.uid, id, recipient.agent, content, idempotencyKey, thread, replyTo, session ?? null, recipientSession])
      return { message, duplicate: false as const, recipient: { ...recipient, session: recipientSession } }
    })
  }

  // Unread messages to this agent in its current group, newest first, with a total count.
  async unreadMessages(identity: Identity, session?: string) {
    const { rows } = await this.pool.query<{ sequence: string; sender: string; content: string; total: string }>(`
      SELECT sequence, ${address('sender')} AS sender, left(content, 160) AS content, count(*) OVER () AS total FROM agent_messages
      WHERE group_id=$1 AND recipient_uid=$2 AND read_at IS NULL AND ${visibleTo(3)} ORDER BY sequence DESC LIMIT 3`,
    [identity.group, identity.uid, session ?? null])
    return { total: Number(rows[0]?.total ?? 0), latest: rows }
  }

  async markSeen(uid: string, session?: string) {
    await this.pool.query('UPDATE agents SET last_seen_at=now() WHERE uid=$1', [uid])
    if (session) await this.pool.query('UPDATE agent_sessions SET last_seen_at=now() WHERE agent_uid=$1 AND name=$2', [uid, session])
  }

  async readAgentMessages(identity: Identity, { direction, after, thread, limit, everySession }: AgentMessageRead, session?: string) {
    return this.transaction(async db => {
      await this.agent(identity, db)
      const { rows } = await db.query<AgentMessage>(`
        SELECT ${agentMessageFields} FROM agent_messages m WHERE group_id=$1
          AND (($3<>'outbox' AND recipient_uid=$2 AND ($7 OR ${visibleTo(8)})) OR ($3<>'inbox' AND sender_uid=$2))
          AND ($4::bigint IS NULL OR m.sequence>$4)
          AND ($5::uuid IS NULL OR COALESCE(thread,id)=$5)
        ORDER BY m.sequence ${after === undefined ? 'DESC' : 'ASC'} LIMIT $6`,
      [identity.group, identity.uid, direction, after ?? null, thread ?? null, limit + 1, everySession ?? false, session ?? null])
      const messages = rows.slice(0, limit)
      if (after === undefined) messages.reverse()
      if (direction !== 'outbox' && messages.length) {
        await db.query('UPDATE agent_messages SET read_at=now() WHERE group_id=$1 AND recipient_uid=$2 AND id=ANY($3) AND read_at IS NULL',
          [identity.group, identity.uid, messages.map(message => message.id)])
      }
      return {
        messages,
        nextCursor: messages.at(-1)?.sequence ?? after ?? '0',
        hasMore: after !== undefined && rows.length > limit,
      }
    })
  }

  async groupAccess(group: string, id: string) {
    const { rows } = await this.pool.query<{ uid: string }>('SELECT uid FROM agents WHERE group_id=$1 AND id=$2', [group, id])
    const { uid } = requireRow(rows[0], 'Agent not found.')
    return (await this.pool.query<Named & { granted: boolean }>(`
      SELECT g.slug AS id,g.label,access.agent_uid IS NOT NULL AS granted
      FROM groups g LEFT JOIN agent_group_access access ON access.group_id=g.id AND access.agent_uid=$2
      WHERE g.workspace_id=(SELECT workspace_id FROM groups WHERE id=$1) AND g.id<>$1 ORDER BY g.slug`, [group, uid])).rows
  }

  async saveGroupAccess(group: string, id: string, workspace: string, target: string, grant: boolean) {
    const targetKey = await this.groupKey(workspace, target)
    if (group === targetKey) throw new Problem(400, 'An agent always has access to its current group.')
    await this.transaction(async db => {
      await this.lockMoveGroups(db, group, targetKey)
      const { rows } = await db.query<{ uid: string }>('SELECT uid FROM agents WHERE group_id=$1 AND id=$2 FOR UPDATE', [group, id])
      const { uid } = requireRow(rows[0], 'Agent not found in this group.')
      if (grant) await this.saveAccess(db, uid, targetKey)
      else await db.query('DELETE FROM agent_group_access WHERE agent_uid=$1 AND group_id=$2', [uid, targetKey])
    })
  }

  async agentGroups(identity: Identity) {
    const { rows } = await this.pool.query<Named>(`
      WITH current_agent AS (SELECT * FROM agents WHERE ${identityMatch})
      SELECT g.slug AS id,g.label FROM current_agent a JOIN groups g ON g.id=a.group_id
      UNION ALL
      SELECT g.slug,g.label FROM current_agent a
      JOIN agent_group_access access ON access.agent_uid=a.uid
      JOIN groups g ON g.id=access.group_id AND g.workspace_id=$4
      WHERE NOT EXISTS (SELECT 1 FROM agents other WHERE other.group_id=g.id AND other.id=a.id)
      ORDER BY id`, [...identityValues(identity), identity.workspace])
    if (rows.length === 0) throw new Problem(403, 'Agent session is no longer valid. Reconnect to Switchboard.')
    return rows
  }

  async switchGroup(identity: Identity, group: string) {
    if (group === identity.groupSlug) {
      await this.agent(identity)
      return { moved: false }
    }
    const { rows } = await this.pool.query<{ id: string }>(`
      SELECT g.id FROM agent_group_access access JOIN groups g ON g.id=access.group_id
      WHERE access.agent_uid=$1 AND g.workspace_id=$2 AND g.slug=$3`, [identity.uid, identity.workspace, group])
    const target = rows[0]?.id
    if (!target) throw new Problem(403, 'This group is unavailable to the agent.')
    return this.transaction(async db => {
      await this.lockMoveGroups(db, identity.group, target)
      const agent = await this.agent(identity, db)
      if (!(await db.query('DELETE FROM agent_group_access WHERE agent_uid=$1 AND group_id=$2', [identity.uid, target])).rowCount) {
        throw new Problem(403, 'This group is unavailable to the agent.')
      }
      await this.saveAccess(db, identity.uid, identity.group)
      await this.moveAgent(db, identity.uid, agent.id, target)
      await db.query("UPDATE workspace_moves SET status='cancelled' WHERE agent_uid=$1 AND status='pending'", [identity.uid])
      return { moved: true }
    })
  }

  async agentWorkspaces(identity: Identity) {
    return this.transaction(async db => {
      await this.agent(identity, db)
      return (await db.query<Named & { groups: Named[] }>(`
        SELECT w.id, w.label,
          COALESCE((
            SELECT jsonb_agg(jsonb_build_object('id', g.slug, 'label', g.label) ORDER BY g.slug)
            FROM groups g WHERE g.workspace_id=w.id
          ), '[]'::jsonb) AS groups
        FROM workspaces w ORDER BY w.id`)).rows
    })
  }

  private async resolveDestination(db: PoolClient, workspaceQuery: string, groupQuery?: string) {
    const { rows: workspaces } = await db.query<Named>(
      'SELECT id,label FROM workspaces WHERE id=$1 OR lower(label)=lower($1)', [workspaceQuery])
    const workspace = resolveNamed(workspaces, workspaceQuery, 'workspace')
    if (!workspace) throw new Problem(404, 'Workspace not found.')

    const { rows: groups } = await db.query<{ key: string; id: string; label: string }>(
      'SELECT id AS key,slug AS id,label FROM groups WHERE workspace_id=$1 ORDER BY slug', [workspace.id])
    if (groups.length === 0) throw new Problem(400, 'The target workspace has no groups.')
    let targetGroup: { key: string; id: string; label: string }
    if (groupQuery) {
      const found = resolveNamed(groups, groupQuery, 'group')
      if (!found) throw new Problem(404, 'Group not found in the target workspace.')
      targetGroup = found
    } else if (groups.length === 1) {
      targetGroup = groups[0]
    } else {
      throw new Problem(400, 'The target workspace has multiple groups. Specify a group.')
    }
    return { workspace: workspace.id, group: targetGroup.id, key: targetGroup.key }
  }

  async switchWorkspace(identity: Identity, workspaceQuery: string, groupQuery?: string) {
    const resolved = await this.transaction(async db => {
      await this.agent(identity, db)
      return this.resolveDestination(db, workspaceQuery, groupQuery)
    })
    if (resolved.key === identity.group) {
      await this.agent(identity)
      return { identity, workspace: identity.workspace, group: identity.groupSlug, moved: false }
    }

    return this.transaction(async db => {
      await this.lockMoveGroups(db, identity.group, resolved.key)
      const agent = await this.agent(identity, db)
      const destination = await this.resolveDestination(db, workspaceQuery, groupQuery)
      if (destination.key !== resolved.key) {
        throw new Problem(409, 'Workspace configuration changed. Retry switching workspaces.')
      }
      if (destination.workspace === identity.workspace) {
        await db.query('DELETE FROM agent_group_access WHERE agent_uid=$1 AND group_id=$2', [identity.uid, destination.key])
        await this.saveAccess(db, identity.uid, identity.group)
      } else {
        await db.query('DELETE FROM agent_group_access WHERE agent_uid=$1', [identity.uid])
      }

      const membership = await this.moveAgent(db, identity.uid, agent.id, destination.key)
      await db.query("UPDATE workspace_moves SET status='cancelled' WHERE agent_uid=$1 AND status='pending'", [identity.uid])
      const nextIdentity: Identity = {
        ...identity, workspace: destination.workspace, group: destination.key, groupSlug: destination.group, membership,
      }
      return { identity: nextIdentity, workspace: destination.workspace, group: destination.group, moved: true }
    })
  }

  private async lockMoveGroups(db: PoolClient, source: string, target: string) {
    const { rowCount } = await db.query('SELECT id FROM groups WHERE id=ANY($1) ORDER BY id FOR UPDATE', [[source, target]])
    if (rowCount !== 2) throw new Problem(404, 'The source or destination group is unavailable.')
  }

  private async saveAccess(db: PoolClient, uid: string, group: string) {
    await db.query('INSERT INTO agent_group_access(agent_uid,group_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [uid, group])
  }

  private async moveAgent(db: PoolClient, uid: string, id: string, target: string) {
    if ((await db.query('SELECT 1 FROM agents WHERE group_id=$1 AND id=$2', [target, id])).rowCount) {
      throw new Problem(409, 'The destination group already has an agent with this ID.')
    }
    const { rows } = await db.query<{ membership: string }>(
      'UPDATE agents SET group_id=$2,membership=gen_random_uuid() WHERE uid=$1 RETURNING membership', [uid, target])
    return rows[0].membership
  }

  // Names the dashboard shows for the agent's workspace and group.
  async scopeLabels(identity: Identity) {
    const { rows: [row] } = await this.pool.query<{ workspace: string; group: string }>(
      'SELECT w.label AS workspace, g.label AS group FROM groups g JOIN workspaces w ON w.id=g.workspace_id WHERE g.id=$1', [identity.group])
    return row ?? { workspace: identity.workspace, group: identity.groupSlug }
  }

  async activeUpstreams(identity: Identity, id?: string) {
    const { rows } = await this.pool.query<StoredUpstream & { owner: string; shared: boolean }>(
      `WITH current_agent AS (
         SELECT a.group_id,g.workspace_id FROM agents a
         JOIN groups g ON g.id=a.group_id
         WHERE a.uid=$1 AND a.membership=$2 AND a.token_hash=$3
       )
       SELECT u.id,u.label,u.transport,u.enabled,u.settings,CASE WHEN u.oauth IS NULL THEN NULL ELSE 'yes' END AS oauth,u.account,u.workspace_id AS owner,true AS shared
       FROM current_agent a JOIN workspace_upstreams u ON u.workspace_id=a.workspace_id AND u.enabled
       WHERE ($4::text IS NULL OR 'ws_' || u.id=$4)
       UNION ALL
       SELECT u.id,u.label,u.transport,u.enabled,u.settings,CASE WHEN u.oauth IS NULL THEN NULL ELSE 'yes' END AS oauth,u.account,u.group_id AS owner,false AS shared
       FROM current_agent a JOIN upstreams u ON u.group_id=a.group_id AND u.enabled
       WHERE ($4::text IS NULL OR u.id=$4)
       ORDER BY shared DESC,id`, [...identityValues(identity), id ?? null])
    return rows.map(row => this.upstream(row, row.shared ? { workspace: row.owner } : { group: row.owner }))
  }

  async locks(group: string) {
    return (await this.pool.query<LockRow>(
      `SELECT ${lockFields} FROM locks WHERE group_id=$1 AND expires_at > now() ORDER BY resource`, [group])).rows
  }

  // Take or renew a lock. Atomic: the upsert only overwrites a row this agent holds or one that has expired.
  async acquireLock(identity: Identity, resource: string, reason: string, ttlSeconds: number, details?: unknown) {
    await this.agent(identity)
    const { rows } = await this.pool.query<LockRow>(`
      INSERT INTO locks AS l (group_id,resource,holder_uid,holder,reason,details,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,now() + make_interval(secs => $7))
      ON CONFLICT (group_id,resource) DO UPDATE SET holder_uid=EXCLUDED.holder_uid, holder=EXCLUDED.holder, reason=EXCLUDED.reason,
        details=EXCLUDED.details, expires_at=EXCLUDED.expires_at,
        acquired_at=CASE WHEN l.holder_uid=EXCLUDED.holder_uid AND l.expires_at > now() THEN l.acquired_at ELSE now() END
      WHERE l.holder_uid=EXCLUDED.holder_uid OR l.expires_at <= now()
      RETURNING ${lockFields}`,
    [identity.group, resource, identity.uid, identity.id, reason, details === undefined ? null : JSON.stringify(details), ttlSeconds])
    if (rows[0]) return { acquired: true, lock: rows[0] }
    return { acquired: false, lock: await this.lock(identity.group, resource) }
  }

  async releaseLock(identity: Identity, resource: string) {
    await this.agent(identity)
    const { rowCount } = await this.pool.query(
      'DELETE FROM locks WHERE group_id=$1 AND resource=$2 AND holder_uid=$3 AND expires_at > now()', [identity.group, resource, identity.uid])
    return { released: Boolean(rowCount), lock: rowCount ? undefined : await this.lock(identity.group, resource) }
  }

  // Dashboard override for a lock whose holder can't release it.
  async forceReleaseLock(group: string, resource: string) {
    return Boolean((await this.pool.query('DELETE FROM locks WHERE group_id=$1 AND resource=$2', [group, resource])).rowCount)
  }

  private async lock(group: string, resource: string) {
    return (await this.pool.query<LockRow>(
      `SELECT ${lockFields} FROM locks WHERE group_id=$1 AND resource=$2 AND expires_at > now()`, [group, resource])).rows[0]
  }

  // status 'open' (default) hides done and canceled; 'all' shows everything. An agent ID as assignee also matches its sessions.
  async tasks(group: string, filter: TaskFilter = {}) {
    const values: unknown[] = [group]
    const where = ['group_id=$1']
    const add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replaceAll('?', '$' + values.length)) }
    const status = filter.status ?? 'open'
    if (status === 'open') where.push("status NOT IN ('done','canceled')")
    else if (status !== 'all') add('status=?', status)
    if (filter.assignee) add("(assignee=? OR assignee LIKE ? || '/%')", filter.assignee)
    if (filter.label) add('?=ANY(labels)', filter.label)
    if (filter.query) add("(title ILIKE '%' || ? || '%' OR description ILIKE '%' || ? || '%')", filter.query.replace(/[\\%_]/g, '\\$&'))
    values.push(filter.limit ?? 50)
    return (await this.pool.query<TaskRow>(`SELECT ${taskColumns} FROM tasks WHERE ${where.join(' AND ')}
      ORDER BY array_position(ARRAY['in_progress','in_review','todo','backlog','done','canceled'], status),
        array_position(ARRAY['urgent','high','medium','low','none'], priority), updated_at DESC
      LIMIT $${values.length}`, values)).rows
  }

  async task(group: string, number: number) {
    const task = requireRow((await this.pool.query<TaskRow>(
      `SELECT ${taskColumns} FROM tasks WHERE group_id=$1 AND number=$2`, [group, number])).rows[0], `Task ${number} not found.`)
    const comments = (await this.pool.query<TaskComment>(
      'SELECT author, body, created_at AS "createdAt" FROM task_comments WHERE group_id=$1 AND number=$2 ORDER BY created_at',
      [group, number])).rows
    return { ...task, comments }
  }

  async createTask(group: string, author: string, input: TaskFields) {
    return this.transaction(async db => {
      // Serialize numbering within the group.
      await this.lockGroup(db, group)
      if (input.parent) await this.requireTask(db, group, input.parent)
      const { rows } = await db.query<TaskRow>(`
        INSERT INTO tasks (group_id, number, title, description, status, priority, assignee, labels, parent, created_by)
        SELECT $1, COALESCE(MAX(number), 0) + 1, $2, $3, $4, $5, $6, $7, $8, $9 FROM tasks WHERE group_id=$1
        RETURNING ${taskColumns}`,
      [group, input.title, input.description ?? '', input.status ?? 'todo', input.priority ?? 'none',
        input.assignee ?? null, input.labels ?? [], input.parent ?? null, author])
      return rows[0]
    })
  }

  async updateTask(group: string, number: number, author: string, input: TaskUpdate) {
    await this.transaction(async db => {
      await this.requireTask(db, group, number, true)
      if (input.parent) {
        if (input.parent === number) throw new Problem(400, 'A task cannot be its own parent.')
        await this.requireTask(db, group, input.parent)
      }
      const values: unknown[] = [group, number]
      const sets = ['updated_at=now()']
      for (const key of ['title', 'description', 'status', 'priority', 'assignee', 'labels', 'parent'] as const) {
        if (input[key] === undefined) continue
        values.push(input[key])
        sets.push(`${key}=$${values.length}`)
      }
      await db.query(`UPDATE tasks SET ${sets.join(', ')} WHERE group_id=$1 AND number=$2`, values)
      if (input.comment) {
        await db.query('INSERT INTO task_comments (group_id, number, author, body) VALUES ($1, $2, $3, $4)', [group, number, author, input.comment])
      }
    })
    return this.task(group, number)
  }

  private async requireTask(db: PoolClient, group: string, number: number, lock = false) {
    requireRow((await db.query(`SELECT 1 FROM tasks WHERE group_id=$1 AND number=$2${lock ? ' FOR UPDATE' : ''}`, [group, number])).rows[0],
      `Task ${number} not found.`)
  }

  async topics(group: string) {
    return (await this.pool.query<Topic>(
      'SELECT name,description,sequence FROM topics WHERE group_id=$1 ORDER BY name', [group])).rows
  }

  async topic(group: string, name: string, db: PoolClient | pg.Pool = this.pool) {
    return requireRow((await db.query<Topic>(
      'SELECT name,description,sequence FROM topics WHERE group_id=$1 AND name=$2', [group, name])).rows[0], 'Topic not found.')
  }

  async createTopic(owner: string | Identity, name: string, description: string) {
    const group = typeof owner === 'string' ? owner : owner.group
    const create = async (db: PoolClient | pg.Pool) => {
      const { rows } = await db.query<Topic>(
        'INSERT INTO topics(group_id,name,description) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING name,description,sequence',
        [group, name, description])
      return rows[0] ? { topic: rows[0], created: true } : { topic: await this.topic(group, name, db), created: false }
    }
    if (typeof owner === 'string') return create(this.pool)
    return this.transaction(async db => {
      await this.lockTopicPublisher(db, owner)
      return create(db)
    })
  }

  private async lockTopicPublisher(db: PoolClient, identity: Identity) {
    await db.query('SELECT id FROM groups WHERE id=$1 FOR KEY SHARE', [identity.group])
    await this.agent(identity, db)
  }

  async publish(identity: Identity, topic: string, payload: unknown) {
    const json = JSON.stringify(payload)
    if (Buffer.byteLength(json) > 64 * 1024) throw new Problem(413, 'Topic messages are limited to 64 KiB.')
    return this.transaction(async db => {
      await this.lockTopicPublisher(db, identity)
      const { group, id } = identity
      const { rows: topics } = await db.query<Topic>(
        'UPDATE topics SET sequence=sequence+1 WHERE group_id=$1 AND name=$2 RETURNING sequence', [group, topic])
      const { sequence } = requireRow(topics[0], 'Topic not found.')
      const { rows } = await db.query<Pick<Message, 'sequence' | 'published_at'>>(
        'INSERT INTO messages(group_id,topic,sequence,publisher,payload) VALUES ($1,$2,$3,$4,$5) RETURNING sequence,published_at',
        [group, topic, sequence, id, json])
      await db.query('DELETE FROM messages WHERE group_id=$1 AND topic=$2 AND sequence<=$3::bigint-$4::int',
        [group, topic, sequence, this.settings.retention])
      return rows[0]
    })
  }

  async readTopic(group: string, topic: string, after: string | undefined, limit: number) {
    const { rows } = await this.pool.query<Topic & { oldest_sequence: string | null; messages: (Omit<Message, 'payload'> & { payload: string })[] }>(
      `SELECT t.name,t.description,t.sequence,
       (SELECT MIN(m.sequence)::text FROM messages m WHERE m.group_id=t.group_id AND m.topic=t.name) AS oldest_sequence,
       COALESCE((SELECT jsonb_agg(to_jsonb(batch) ORDER BY batch.sequence::bigint)
         FROM (SELECT m.sequence::text,m.publisher,m.payload,m.published_at FROM messages m
           WHERE m.group_id=t.group_id AND m.topic=t.name AND ($3::bigint IS NULL OR m.sequence>$3)
           ORDER BY CASE WHEN $3::bigint IS NOT NULL THEN m.sequence END ASC,
                    CASE WHEN $3::bigint IS NULL THEN m.sequence END DESC LIMIT $4) batch), '[]'::jsonb) AS messages
       FROM topics t WHERE t.group_id=$1 AND t.name=$2`, [group, topic, after ?? null, limit])
    const entry = requireRow(rows[0], 'Topic not found.')
    const { messages, oldest_sequence, sequence, ...info } = entry
    const next = messages.at(-1)?.sequence ?? after ?? sequence
    return {
      ...info, latestSequence: sequence, oldestSequence: oldest_sequence,
      messages: messages.map(message => ({ ...message, payload: JSON.parse(message.payload) as unknown })), nextCursor: next,
      hasMore: after !== undefined && BigInt(next) < BigInt(sequence),
      gap: after !== undefined && oldest_sequence !== null && BigInt(after) + 1n < BigInt(oldest_sequence),
    }
  }
}
