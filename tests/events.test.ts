import { createServer } from 'node:http'
import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { QueueEvents } from '../server/events.ts'

test('two browser tabs share one upstream SSE stream, coalesce events and never receive the payload', async (t) => {
  let streams = 0,
    refreshes = 0
  const upstream = createServer((req, res) => {
    streams++
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: private-1\n\n')
    res.write('data: private-2\n\n')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const port = (server: typeof upstream) => (server.address() as { port: number }).port
  const m = {
    state: 'running' as const,
    message: '',
    rigs: [],
    tasks: [],
    endpoint: `http://127.0.0.1:${port(upstream)}`,
  }
  const events = new QueueEvents(async () => {
    refreshes++
    return m
  })
  const downstream = createServer((req, res) => {
    events.add(res)
    events.watch(m, () => undefined)
  })
  downstream.listen(0, '127.0.0.1')
  await once(downstream, 'listening')
  t.after(() => {
    events.disconnect()
    upstream.closeAllConnections()
    downstream.closeAllConnections()
    upstream.close()
    downstream.close()
  })
  const tabs = await Promise.all(
    [1, 2].map(async () => {
      const r = await fetch(`http://127.0.0.1:${port(downstream)}`, {
        signal: AbortSignal.timeout(4000),
      })
      const reader = r.body!.getReader()
      let text = ''
      try {
        while (!text.includes('data:')) text += new TextDecoder().decode((await reader.read()).value)
      } finally {
        await reader.cancel()
      }
      return text
    }),
  )
  for (const tab of tabs) {
    assert.match(tab, /data: changed/)
    assert.doesNotMatch(tab, /private/)
  }
  assert.equal(streams, 1)
  assert.equal(refreshes, 1)
})
