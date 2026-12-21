import { settings } from './domain.js'
import { application } from './http.js'

async function start() {
  const config = settings()
  const app = await application(config)
  app.server.on('error', error => {
    console.error('Could not listen.', 'code' in error ? error.code : '')
    void app.close().finally(() => { process.exitCode = 1 })
  })
  app.server.listen(config.port, '0.0.0.0', () => {
    const binding = app.server.address()
    console.log(`MCP Switchboard listening on port ${typeof binding === 'object' && binding ? binding.port : config.port}`)
  })
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void app.close().catch(() => { process.exitCode = 1 })
    })
  }
}

start().catch(error => {
  if (error instanceof Error && error.name === 'ZodError' && 'issues' in error) {
    console.error('Invalid configuration. Verify ADMIN_TOKEN, ENCRYPTION_KEY, limits and any stdio manifest.')
  } else {
    console.error('Could not start MCP Switchboard. Verify configuration, PostgreSQL connectivity and the web assets.')
  }
  process.exitCode = 1
})
