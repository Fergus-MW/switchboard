import { lookup } from 'node:dns'
import { BlockList, isIP } from 'node:net'
import { Agent } from 'undici'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'

const denied = new BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) denied.addSubnet(address, bits)
const ipv6Global = new BlockList()
ipv6Global.addSubnet('2000::', 3, 'ipv6')
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  denied.addSubnet(address, bits, 'ipv6')
}

export function publicAddress(address: string, family: number) {
  if (family === 4) return !denied.check(address, 'ipv4')
  return family === 6 && ipv6Global.check(address, 'ipv6') && !denied.check(address, 'ipv6')
}

export function publicHttps(input: string | URL) {
  const url = new URL(input)
  const hostname = url.hostname.replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (url.protocol !== 'https:' || url.username || url.password || !hostname.includes('.') ||
    hostname.endsWith('.localhost') || isIP(hostname)) {
    throw new Error('Connector URLs must be public HTTPS hostnames.')
  }
  return url
}

export function publicNetwork() {
  const dispatcher = new Agent({
    connect: {
      lookup(host, options, callback) {
        lookup(host, { ...options, all: true }, (error, records) => {
          const available = records?.filter(record => publicAddress(record.address, record.family)) ?? []
          if (error || !available.length || available.length !== records.length) {
            callback(error ?? new Error('Connector hostname resolves outside the public Internet.'), '', 0)
          } else if (options.all) callback(null, available)
          else callback(null, available[0].address, available[0].family)
        })
      },
    },
  })
  const request: FetchLike = async (input, init) => {
    const requestOptions = { ...init, redirect: 'error', dispatcher } as const
    return fetch(publicHttps(input), requestOptions)
  }
  return { request, close: () => dispatcher.destroy() }
}
