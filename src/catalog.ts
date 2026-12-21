import { readFile } from 'node:fs/promises'
import * as z from 'zod'
import { description, label, Problem, slug } from './domain.js'
import { publicHttps } from './public-network.js'

const schema = z.object({
  id: z.string().min(1).max(200), alias: slug, title: label, description, url: z.url(),
  transport: z.enum(['http', 'sse']), auth: z.enum(['oauth', 'headers', 'none', 'discover']),
  oauthScope: z.string().min(1).max(2048).optional(),
  headers: z.array(z.object({ name: z.string().max(100), required: z.boolean() })).max(16),
  // A service Compose runs next to the gateway, so its URL is internal.
  local: z.literal(true).optional(),
  // One pasted secret, sent as this header, instead of a JSON headers field.
  token: z.object({ header: z.string().max(100), label }).optional(),
})
export type CatalogEntry = z.infer<typeof schema>

export class Catalog {
  private readonly index: Map<string, CatalogEntry>

  constructor(readonly entries: CatalogEntry[]) {
    this.index = new Map(entries.map(entry => [entry.id, entry]))
  }
  static async load() {
    const data = await readFile(new URL('../web/connectors.json', import.meta.url), 'utf8')
    const entries = z.array(schema).parse(JSON.parse(data))
    for (const entry of entries) if (!entry.local) publicHttps(entry.url)
    return new Catalog(entries)
  }
  find(id: string) {
    return this.index.get(id)
  }
  get(id: string) {
    const entry = this.find(id)
    if (!entry) throw new Problem(404, 'Connector not found in the library.')
    return entry
  }
  list(query: string, auth: string, offset: number) {
    const terms = query.toLowerCase().trim().split(/\s+/)
    const matches = this.entries.filter(entry => {
      if (auth && entry.auth !== auth) return false
      const searchable = `${entry.title} ${entry.id} ${entry.description}`.toLowerCase()
      return terms.every(term => searchable.includes(term))
    })
    return { total: this.entries.length, matching: matches.length, entries: matches.slice(offset, offset + 24) }
  }
}
