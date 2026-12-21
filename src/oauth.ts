import { randomBytes } from 'node:crypto'
import { auth, extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientProvider, OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { digest, Problem } from './domain.js'
import type { Settings, UpstreamInput } from './domain.js'
import { publicHttps, publicNetwork } from './public-network.js'
import type { Store, Upstream, UpstreamScope } from './store.js'

export type OAuthCredentials = {
  client: OAuthClientInformationMixed
  tokens: OAuthTokens
  discovery: OAuthDiscoveryState
  expiresAt?: number
  callback: string
  account?: string
}

function accountFromClaims(claims: Record<string, unknown>) {
  const account = [claims.email, claims.preferred_username, claims.upn].find(value => typeof value === 'string' && value)
  return account === undefined ? undefined : String(account).slice(0, 200)
}

// The signed-in account, when the provider names it in an ID token or JWT access token. Display only; not verified.
export function accountFromTokens(tokens: OAuthTokens) {
  for (const token of [tokens.id_token, tokens.access_token]) {
    const parts = typeof token === 'string' ? token.split('.') : []
    if (parts.length !== 3) continue
    try {
      const account = accountFromClaims(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')))
      if (account) return account
    } catch { /* Not a JWT. */ }
  }
  return undefined
}
export const authorizationExpired = 'Connector authorization expired. Reconnect it in the dashboard.'
type Install = { scope: UpstreamScope; id: string; config: UpstreamInput; catalogId: string; version?: string; authorizationScope?: string }
type Pending = { provider: Provider; expires: number; install: Install }

export function clientMetadata(callback: string, secret = false): OAuthClientMetadata {
  return {
    client_name: 'MCP Switchboard', redirect_uris: [callback],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    token_endpoint_auth_method: secret ? 'client_secret_basic' : 'none',
  }
}

class Provider implements OAuthClientProvider {
  client?: OAuthClientInformationMixed
  tokenSet?: OAuthTokens
  discovery?: OAuthDiscoveryState
  expiresAt?: number
  account?: string
  authorizeUrl?: URL
  private verifier?: string

  constructor(readonly redirectUrl: string, private readonly stateValue?: string, initial?: OAuthCredentials) {
    this.client = initial?.client
    this.tokenSet = initial?.tokens
    this.discovery = initial?.discovery
    this.expiresAt = initial?.expiresAt
    this.account = initial?.account
  }
  get clientMetadata() {
    const metadata = clientMetadata(this.redirectUrl, Boolean(this.client?.client_secret))
    const supported = this.discovery?.authorizationServerMetadata?.grant_types_supported
    if (supported && !supported.includes('refresh_token')) metadata.grant_types = ['authorization_code']
    return metadata
  }
  clientMetadataUrl?: string
  state() { return this.stateValue ?? '' }
  clientInformation() { return this.client }
  saveClientInformation(value: OAuthClientInformationMixed) { this.client = value }
  tokens() { return this.tokenSet }
  saveTokens(value: OAuthTokens) {
    this.tokenSet = { ...value, refresh_token: value.refresh_token ?? this.tokenSet?.refresh_token }
    this.expiresAt = typeof value.expires_in === 'number' ? Date.now() + value.expires_in * 1000 : undefined
    this.account = accountFromTokens(value) ?? this.account
  }
  redirectToAuthorization(url: URL) { this.authorizeUrl = url }
  saveCodeVerifier(value: string) { this.verifier = value }
  codeVerifier() {
    if (!this.verifier) throw new Error('OAuth confirmation has no stored verifier.')
    return this.verifier
  }
  discoveryState() { return this.discovery }
  saveDiscoveryState(state: OAuthDiscoveryState) {
    const issuer = publicHttps(state.authorizationServerUrl)
    const metadata = state.authorizationServerMetadata
    if (metadata?.issuer && publicHttps(metadata.issuer).href.replace(/\/$/, '') !== issuer.href.replace(/\/$/, '')) {
      throw new Error('OAuth authorization server did not confirm its issuer.')
    }
    if (this.client?.issuer) {
      if (new URL(this.client.issuer).href !== issuer.href) throw new Error(`OAuth client belongs to a different authorization server. Use ${state.authorizationServerUrl} as the issuer.`)
      this.client = { ...this.client, issuer: state.authorizationServerUrl }
    }
    this.discovery = state
  }
  credentials(): OAuthCredentials {
    if (!this.client || !this.discovery || !this.tokenSet?.access_token) throw new Error('OAuth exchange returned no usable credential.')
    return { client: this.client, tokens: this.tokenSet, discovery: this.discovery, expiresAt: this.expiresAt, callback: this.redirectUrl, account: this.account }
  }
}

const oauthTimeout = 40_000

function endpoint(config: UpstreamInput) {
  if (config.transport === 'stdio') throw new Problem(400, 'OAuth is available for remote MCP connections.')
  return config.url
}

export class OAuth {
  private readonly attempts = new Map<string, Pending>()
  private readonly refreshes = new Map<string, Promise<string>>()
  private readonly network = publicNetwork()
  readonly publicRequest: FetchLike

  constructor(private readonly store: Store, readonly settings: Settings, network?: FetchLike) {
    this.publicRequest = network ?? this.network.request
  }
  private bounded(timeout = AbortSignal.timeout(oauthTimeout)): FetchLike {
    return (url, init) => this.publicRequest(url, {
      ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    })
  }
  private discardExpired() {
    for (const [key, pending] of this.attempts) {
      if (pending.expires <= Date.now()) this.attempts.delete(key)
    }
  }
  async start(install: Install, client?: OAuthClientInformationMixed) {
    const callback = this.settings.oauthCallback
    if (!callback) throw new Problem(409, 'OAuth requires an HTTPS dashboard or a configured loopback callback.')
    this.discardExpired()
    if (this.attempts.size >= 32) throw new Problem(429, 'Too many pending connector authorizations. Try again shortly.')
    const state = randomBytes(32).toString('base64url')
    const provider = new Provider(callback.href, state)
    if (client?.issuer) publicHttps(client.issuer)
    provider.client = client
    if (this.settings.publicUrl.protocol === 'https:' && callback.protocol === 'https:') {
      provider.clientMetadataUrl = new URL('/oauth/client-metadata', this.settings.publicUrl).href
    }
    const key = digest(state)
    this.attempts.set(key, { provider, expires: Date.now() + 10 * 60_000, install })
    const timeout = AbortSignal.timeout(oauthTimeout)
    try {
      const serverUrl = endpoint(install.config)
      const request = this.bounded(timeout)
      const sse = install.config.transport === 'sse'
      const response = await request(serverUrl, sse ? { headers: { Accept: 'text/event-stream' } } : {
        method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
          protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'MCP Switchboard', version: '1.0.0' },
        } }),
      })
      const advertised = extractWWWAuthenticateParams(response)
      await response.body?.cancel()
      if (response.status >= 500) throw new Problem(502, 'This connector is temporarily unavailable.')
      if (response.status !== 401 && response.status !== 403) throw new Problem(400, 'This endpoint did not request OAuth authentication.')
      const result = await auth(provider, {
        serverUrl, fetchFn: request, resourceMetadataUrl: advertised.resourceMetadataUrl,
        scope: install.authorizationScope ?? advertised.scope,
      })
      if (result !== 'REDIRECT' || !provider.authorizeUrl) throw new Error('OAuth did not supply an authorization URL.')
      return { authorizeUrl: publicHttps(provider.authorizeUrl).href }
    } catch (error) {
      this.attempts.delete(key)
      if (error instanceof Problem) throw error
      if (timeout.aborted) {
        console.warn('Connector authorization discovery timed out.')
        throw new Problem(504, 'The connector took too long to start. Try Connect again.')
      }
      const message = error instanceof Error ? error.message : String(error)
      console.warn('Connector authorization start failed:', message)
      if (message.includes('dynamic client registration')) {
        throw new Problem(400, 'This provider needs your own OAuth app. Open the connector options, expand "Use a registered OAuth client" and enter its issuer URL, client ID and client secret.')
      }
      if (message.includes('different authorization server')) {
        throw new Problem(400, message.replace('OAuth client belongs to a different authorization server.', 'The issuer URL does not match this provider.'))
      }
      throw new Problem(502, 'Could not start OAuth. The provider may require a registered OAuth client or a different callback URL.')
    }
  }
  async finish(state: string, code: string | null, issuer: string | null) {
    this.discardExpired()
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new Problem(400, 'Invalid connector authorization state.')
    const key = digest(state)
    const pending = this.attempts.get(key)
    if (!pending?.provider.authorizeUrl) throw new Problem(400, 'Connector authorization expired. Start again from the dashboard.')
    this.attempts.delete(key)
    if (!code) return undefined
    if (code.length > 8192) throw new Problem(400, 'Invalid connector authorization code.')
    const { provider, install } = pending
    const expectedIssuer = provider.discovery?.authorizationServerUrl
    if (issuer && (!expectedIssuer || new URL(issuer).href !== new URL(expectedIssuer).href)) {
      throw new Problem(400, 'Connector authorization came from a different provider.')
    }
    try {
      const result = await auth(provider, { serverUrl: endpoint(install.config), authorizationCode: code, fetchFn: this.bounded() })
      if (result !== 'AUTHORIZED') throw new Error('OAuth exchange was not authorized.')
      await this.store.saveUpstream(install.scope, install.id, install.config, install.version === undefined, {
        catalogId: install.catalogId, credentials: provider.credentials(), expectedVersion: install.version,
      })
      return install.scope
    } catch {
      throw new Problem(502, 'Could not save the authorized connection. Check the provider setup and choose an unused connection ID.')
    }
  }
  async token(upstream: Upstream, rejected?: string): Promise<string> {
    const credentials = await this.store.oauthCredentials(upstream)
    const valid = credentials.expiresAt === undefined || credentials.expiresAt > Date.now() + 5000
    if (valid && credentials.tokens.access_token !== rejected) return credentials.tokens.access_token
    const running = this.refreshes.get(upstream.version)
    if (running) return running
    const refresh = this.refresh(upstream, rejected)
    this.refreshes.set(upstream.version, refresh)
    try { return await refresh } finally { this.refreshes.delete(upstream.version) }
  }
  private async refresh(upstream: Upstream, rejected?: string) {
    try {
      const credentials = await this.store.oauthCredentials(upstream)
      const valid = credentials.expiresAt === undefined || credentials.expiresAt > Date.now() + 5000
      if (valid && credentials.tokens.access_token !== rejected) return credentials.tokens.access_token
      if (!credentials.tokens.refresh_token) throw new Error('The provider issued no refresh token.')
      const provider = new Provider(credentials.callback, undefined, credentials)
      const result = await auth(provider, { serverUrl: endpoint(upstream.config), fetchFn: this.bounded() })
      if (result !== 'AUTHORIZED') throw new Error('The provider requires authorization again.')
      const updated = provider.credentials()
      await this.store.refreshOAuthCredentials(upstream, updated)
      return updated.tokens.access_token
    } catch {
      throw new Problem(502, authorizationExpired)
    }
  }
  // The account from the issuer's OIDC userinfo endpoint, for providers whose tokens don't name it.
  async userinfoAccount(upstream: Upstream) {
    const url = (await this.store.oauthCredentials(upstream)).discovery.authorizationServerMetadata?.userinfo_endpoint as string | undefined
    if (!url) return undefined
    const response = await this.bounded(AbortSignal.timeout(10_000))(publicHttps(url).href, {
      headers: { Authorization: 'Bearer ' + await this.token(upstream), Accept: 'application/json' },
    })
    if (!response.ok) {
      await response.body?.cancel()
      return undefined
    }
    return accountFromClaims(await response.json() as Record<string, unknown>)
  }
  async close() {
    this.attempts.clear()
    await this.network.close()
  }
}
