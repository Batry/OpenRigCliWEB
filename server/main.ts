import { buildApp } from './app.ts'
const port = Number(process.env.RIGWEB_PORT || 4173)
const app = await buildApp(port)
await app.listen({ port, host: '127.0.0.1' })
console.log(`RIGcliWeb  http://localhost:${port}`)
for (const s of ['SIGTERM', 'SIGINT'])
  process.once(s, async () => {
    await app.close()
    process.exit(0)
  })
