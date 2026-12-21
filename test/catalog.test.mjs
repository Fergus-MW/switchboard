import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Catalog } from '../dist/catalog.js'
import { publicAddress, publicHttps } from '../dist/public-network.js'

test('bundled library contains at least 200 distinct concrete remote connections', async () => {
  const catalog = await Catalog.load()
  const entries = catalog.entries
  assert.ok(entries.length >= 200)
  assert.equal(new Set(entries.map(item => item.id)).size, entries.length)
  assert.equal(new Set(entries.map(item => item.url)).size, entries.length)
  assert.ok(entries.every(item => !/[{}]/.test(item.url)))
  assert.ok(entries.every(entry => !new URL(entry.url).hostname.endsWith('proscendia.com')))
  assert.ok(catalog.list('notion', 'oauth', 0).entries.some(item => item.id === 'com.notion/mcp'))
  const wispr = catalog.get('ai.wisprflow/mcp')
  assert.equal(wispr.alias, 'wispr-flow')
  assert.equal(wispr.auth, 'oauth')
  assert.equal(wispr.url, 'https://api.wisprflow.ai/connect/mcp')
  const slack = catalog.get('com.slack/mcp')
  assert.equal(slack.alias, 'slack')
  assert.equal(slack.auth, 'oauth')
  assert.equal(slack.url, 'https://mcp.slack.com/mcp')
  const vercel = catalog.get('com.vercel/mcp')
  assert.equal(vercel.alias, 'vercel')
  assert.equal(vercel.auth, 'oauth')
  assert.equal(vercel.url, 'https://mcp.vercel.com')
  const monid = catalog.get('ai.monid/mcp')
  assert.equal(monid.alias, 'monid')
  assert.equal(monid.auth, 'oauth')
  assert.equal(monid.url, 'https://mcp.monid.ai/v1')
  const figma = catalog.get('com.figma.mcp/mcp')
  assert.deepEqual(figma.token, { header: 'X-Figma-Token', label: 'Personal access token' })
  assert.ok(entries.every(entry => entry.local || new URL(entry.url).protocol === 'https:'))
})

test('catalog networking rejects nonpublic hosts, mapped IPv4 addresses, and private ranges', () => {
  for (const uri of ['https://127.0.0.1/mcp', 'https://[::1]/mcp', 'https://metadata/mcp', 'http://public.example.org']) {
    assert.throws(() => publicHttps(uri))
  }
  for (const ip of ['10.0.0.2', '169.254.169.254', '192.168.1.1', '100.64.0.1', '127.0.0.1']) {
    assert.equal(publicAddress(ip, 4), false)
  }
  for (const ip of ['::ffff:127.0.0.1', 'fe80::1', 'fc00::1', '2001:db8::1']) {
    assert.equal(publicAddress(ip, 6), false)
  }
  assert.equal(publicAddress('8.8.8.8', 4), true)
  assert.equal(publicAddress('2606:4700:4700::1111', 6), true)
})
