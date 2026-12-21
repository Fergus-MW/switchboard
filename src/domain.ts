import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import * as z from 'zod'

export class Problem extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

export const slug = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/, 'Use 1–24 lowercase letters, digits or hyphens, beginning with a letter.')
export const topicName = z.string().max(128).regex(/^\/(?:[A-Za-z][A-Za-z0-9_]*)(?:\/[A-Za-z][A-Za-z0-9_]*)*$/, 'Use a topic path such as /jobs/ready.')
export const label = z.string().trim().min(1).max(100)
export const description = z.string().trim().max(500)
export const sequence = z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine(value => BigInt(value) <= 9223372036854775807n)
export const taskStatuses = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'] as const
export const taskPriorities = ['none', 'urgent', 'high', 'medium', 'low'] as const
export const taskFields = z.strictObject({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(20000).optional(),
  status: z.enum(taskStatuses).optional(),
  priority: z.enum(taskPriorities).optional(),
  assignee: z.string().trim().min(1).max(100).nullable().optional(),
  labels: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  parent: z.number().int().positive().nullable().optional(),
})
export type TaskFields = z.infer<typeof taskFields>
export const taskUpdate = taskFields.partial().extend({ comment: z.string().trim().min(1).max(10000).optional() })
export type TaskUpdate = z.infer<typeof taskUpdate>
export const upstreamKinds = ['http', 'sse', 'stdio'] as const
const headerName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/).refine(name =>
  !/^(host|connection|proxy-.*|transfer-encoding|content-length|content-type|accept|origin|mcp-.*|last-event-id|upgrade|cookie)$/i.test(name))
const remoteUrl = z.url({ protocol: /^https?$/ }).max(2048).refine(value => {
  const url = new URL(value)
  return !url.username && !url.password && !url.hash && !url.search
}, 'Use an HTTP(S) endpoint without credentials, query parameters or a fragment.')

const remoteSettings = z.strictObject({
  url: remoteUrl,
  headers: z.record(headerName, z.string().max(8192).regex(/^[\t\x20-\x7e]*$/)).refine(value => {
    const keys = Object.keys(value).map(key => key.toLowerCase())
    return keys.length <= 16 && new Set(keys).size === keys.length
  }).optional(),
})
const upstreamBase = { label, enabled: z.boolean().default(true) }
export const upstreamInput = z.discriminatedUnion('transport', [
  z.strictObject({ ...upstreamBase, transport: z.literal('http'), ...remoteSettings.shape }),
  z.strictObject({ ...upstreamBase, transport: z.literal('sse'), ...remoteSettings.shape }),
  z.strictObject({ ...upstreamBase, transport: z.literal('stdio'), command: slug }),
])
export type UpstreamInput = z.output<typeof upstreamInput>

const commandSchema = z.strictObject({
  command: z.string().regex(/^\//),
  args: z.array(z.string()).default([]),
  cwd: z.string().regex(/^\//).optional(),
  env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
})
export type Command = z.output<typeof commandSchema>
const commandFile = z.record(slug, commandSchema)

function privateIPv4(hostname: string) {
  if (!isIPv4(hostname)) return false
  const [first, second] = hostname.split('.').map(Number)
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
}

export function settings() {
  const env = process.env
  const token = z.string().min(32).regex(/^[!-~]+$/).parse(env.ADMIN_TOKEN)
  const encryptionKey = Buffer.from(z.string().regex(/^[a-fA-F0-9]{64}$/).parse(env.ENCRYPTION_KEY), 'hex')
  const publicUrl = new URL(env.PUBLIC_URL || 'http://localhost:8080')
  if (!['http:', 'https:'].includes(publicUrl.protocol) || publicUrl.href !== publicUrl.origin + '/') {
    throw new Error('PUBLIC_URL must be the origin of the dashboard.')
  }
  const localHttp = ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)
  const privateHttp = env.ALLOW_PRIVATE_HTTP === 'true' && privateIPv4(publicUrl.hostname)
  if (publicUrl.protocol === 'http:' && !localHttp && !privateHttp) {
    throw new Error('Use HTTPS for a non-local PUBLIC_URL, or opt in to HTTP for a private IPv4 address with ALLOW_PRIVATE_HTTP=true.')
  }
  const callbackOrigin = env.OAUTH_CALLBACK_ORIGIN ? new URL(env.OAUTH_CALLBACK_ORIGIN) :
    publicUrl.protocol === 'https:' || localHttp ? publicUrl : undefined
  if (callbackOrigin && (callbackOrigin.href !== callbackOrigin.origin + '/' ||
    (callbackOrigin.protocol !== 'https:' && (callbackOrigin.protocol !== 'http:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(callbackOrigin.hostname))))) {
    throw new Error('OAUTH_CALLBACK_ORIGIN must be an HTTPS origin or a loopback HTTP origin.')
  }
  const oauthCallback = callbackOrigin && new URL('/oauth/callback', callbackOrigin)
  const commands = env.STDIO_CONFIG ? commandFile.parse(JSON.parse(readFileSync(env.STDIO_CONFIG, 'utf8'))) : {}
  return {
    token, encryptionKey, publicUrl, oauthCallback, commands,
    port: z.coerce.number().int().min(0).max(65535).parse(env.PORT || 8080),
    retention: z.coerce.number().int().min(10).max(10000).parse(env.TOPIC_RETENTION || 1000),
    maxSessions: z.coerce.number().int().min(1).max(10000).parse(env.MAX_SESSIONS || 100),
    idleMs: z.coerce.number().int().min(60).max(86400).parse(env.SESSION_IDLE_SECONDS || 7200) * 1000,
  }
}
export type Settings = ReturnType<typeof settings>

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function secretMatches(left: string, right: string) {
  return timingSafeEqual(Buffer.from(digest(left), 'hex'), Buffer.from(digest(right), 'hex'))
}

export function agentKey() {
  return 'sb_' + randomBytes(32).toString('base64url')
}

export function seal(value: unknown, key: Buffer, scope: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(scope))
  return Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString('base64url')
}

export function unseal<T>(value: string, key: Buffer, scope: string): T {
  const payload = Buffer.from(value, 'base64url')
  const cipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, 12))
  cipher.setAAD(Buffer.from(scope))
  cipher.setAuthTag(payload.subarray(-16))
  return JSON.parse(Buffer.concat([cipher.update(payload.subarray(12, -16)), cipher.final()]).toString())
}
