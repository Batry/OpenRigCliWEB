import { get, type ServerResponse } from 'node:http'
import type { Monitor } from '../shared/types.ts'

// All tabs share one stream. Only forward a change notification, never raw events.
export class QueueEvents {
  private clients = new Set<ServerResponse>()
  private source?: ReturnType<typeof get>
  private target?: string
  private retry = 0
  private timer?: NodeJS.Timeout
  constructor(private refresh: () => Promise<Monitor>) {}
  add(response: ServerResponse) {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    })
    response.write(': ready\n\n')
    this.clients.add(response)
    const timer = setInterval(() => response.write(': ping\n\n'), 20000)
    response.once('close', () => {
      clearInterval(timer)
      this.clients.delete(response)
      if (!this.clients.size) this.disconnect()
    })
  }
  watch(m: Monitor, token: () => string | undefined) {
    if (m.state !== 'running' || !m.endpoint || !this.clients.size) {
      this.disconnect()
      return
    }
    if ((this.target === m.endpoint && this.source) || Date.now() < this.retry) return
    this.disconnect()
    this.target = m.endpoint
    const auth = token()
    const req = get(m.endpoint + '/api/queue/sse', {
      agent: false,
      headers: auth ? { Authorization: `Bearer ${auth}` } : {},
    })
    this.source = req
    const end = () => {
      if (req === this.source) {
        this.retry = Date.now() + 5000
        this.disconnect()
      }
    }
    req.on('error', end)
    req.on('response', (res) => {
      if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('text/event-stream')) {
        res.destroy()
        end()
        return
      }
      res.on('close', end).on('error', end)
      res.on('data', () => {
        if (this.timer) return
        this.timer = setTimeout(async () => {
          this.timer = undefined
          await this.refresh()
          for (const client of this.clients) client.write('data: changed\n\n')
        }, 250)
      })
    })
  }
  close() {
    this.disconnect()
    for (const client of this.clients) client.end()
  }
  disconnect() {
    this.source?.destroy()
    this.source = undefined
    this.target = undefined
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
