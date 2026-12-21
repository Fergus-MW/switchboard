import assert from 'node:assert/strict'
import { test } from 'node:test'
import { settings } from '../dist/domain.js'

test('allows private IPv4 HTTP only with the deployment opt-in', () => {
  const overrides = ['ADMIN_TOKEN', 'ENCRYPTION_KEY', 'STDIO_CONFIG', 'ALLOW_PRIVATE_HTTP', 'PUBLIC_URL']
  const previous = new Map(overrides.map(key => [key, process.env[key]]))
  try {
    process.env.ADMIN_TOKEN = 'a'.repeat(64)
    process.env.ENCRYPTION_KEY = '0'.repeat(64)
    delete process.env.STDIO_CONFIG
    delete process.env.ALLOW_PRIVATE_HTTP
    process.env.PUBLIC_URL = 'http://localhost:8080'
    assert.equal(settings().publicUrl.origin, 'http://localhost:8080')

    process.env.PUBLIC_URL = 'http://10.0.0.2:8080'
    assert.throws(settings, /Use HTTPS/)
    process.env.ALLOW_PRIVATE_HTTP = 'true'
    assert.equal(settings().publicUrl.origin, 'http://10.0.0.2:8080')
    for (const hostname of ['172.16.0.2', '172.31.0.2', '192.168.0.2']) {
      process.env.PUBLIC_URL = 'http://' + hostname
      assert.equal(settings().publicUrl.hostname, hostname)
    }
    for (const hostname of ['172.15.0.2', '172.32.0.2', '8.8.8.8', 'example.com', '[2001:db8::1]']) {
      process.env.PUBLIC_URL = 'http://' + hostname
      assert.throws(settings, /Use HTTPS/)
    }
    process.env.PUBLIC_URL = 'https://example.com'
    assert.equal(settings().publicUrl.origin, 'https://example.com')
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
