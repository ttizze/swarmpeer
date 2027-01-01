/** The parts of Cloudflare's runtime that a board uses, in memory and with a clock that tests move. */
import { registerHooks } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import type { FromServer, ToServer } from '../src/wire.ts'

registerHooks({
  resolve: (name, context, next) =>
    name === 'cloudflare:workers' ? { url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }', shortCircuit: true } : next(name, context),
})

export class Clock {
  now = 1_800_000_000_000
}

/** The server's end of a connection. Both directions keep their messages until the test delivers them. */
export class Line {
  /** 1 is open, 2 was closed by the server, and 3 is gone. */
  readyState = 1
  toClient: FromServer[] = []
  toServer: ToServer[] = []
  code = 0
  private kept = ''
  serializeAttachment(x: unknown) { this.kept = JSON.stringify(x) }
  deserializeAttachment() { return JSON.parse(this.kept) }
  send(text: string) {
    if (this.readyState !== 1) throw Error("Can't call WebSocket send() after close().")
    this.toClient.push(JSON.parse(text))
  }
  close(code: number) { if (this.readyState === 1) Object.assign(this, { readyState: 2, code }) }
}

const { Board, LIMITS: limits } = await import('../src/board.ts')
export { limits }

export class Server {
  lines: Line[] = []
  alarm: number | null = null
  db = new DatabaseSync(':memory:')
  private object: InstanceType<typeof Board>
  readonly clock: Clock
  private readonly env: object

  constructor(clock: Clock, env: object = {}) {
    this.clock = clock
    this.env = env
    Object.assign(globalThis, {
      WebSocket: { OPEN: 1 },
      Response: class { constructor(_body: unknown, init: object) { Object.assign(this, init) } },
    })
    Date.now = () => this.clock.now
    this.object = this.wake()
  }

  /** The runtime drops the object from memory whenever it likes, and keeps connections and storage. */
  sleep() { this.object = this.wake() }

  private wake() {
    const rows = (query: string, bindings: unknown[]) => {
      if (!bindings.length && /;\s*\S/.test(query)) { this.db.exec(query); return [] }
      return this.db.prepare(query).all(...(bindings as string[]))
    }
    const sql = {
      exec: (query: string, ...bindings: unknown[]) => {
        const all = rows(query, bindings)
        return { toArray: () => all, [Symbol.iterator]: () => all[Symbol.iterator](), one: () => { if (all.length !== 1) throw Error(`${all.length} rows`); return all[0] } }
      },
    }
    const storage = {
      sql,
      getAlarm: async () => this.alarm,
      setAlarm: async (at: number) => { this.alarm = at },
      deleteAlarm: async () => { this.alarm = null },
      deleteAll: async () => { this.db = new DatabaseSync(':memory:') },
    }
    const ctx = {
      id: { name: 'a'.repeat(32) },
      storage,
      acceptWebSocket: () => {}, getWebSockets: () => this.lines.filter((l) => l.readyState < 3),
    }
    return new Board(ctx as never, this.env as never)
  }

  connect(...first: ToServer[]): Line {
    const line = new Line()
    line.toServer.push(...first)
    Object.assign(globalThis, { WebSocketPair: class { 0 = {}; 1 = line } })
    this.lines.push(line)
    this.object.fetch(new Request('https://board.test/v1/boards/0'))
    return line
  }

  /** The connection is gone, with everything that was on its way. */
  cut(line: Line) {
    if (line.readyState === 3) return
    line.readyState = 3
    this.object.webSocketClose(line as never)
  }

  async handle(line: Line) {
    if (!line.toServer.length) return
    const m = line.toServer.shift()
    // Until the other side hears that it was closed, it may go on sending.
    if (line.readyState < 3) await this.object.webSocketMessage(line as never, JSON.stringify(m))
  }

  async pass(ms: number) {
    this.clock.now += ms
    while (this.alarm !== null && this.alarm <= this.clock.now) { this.alarm = null; await this.object.alarm() }
  }

  // What is stored. A board that has ended has nothing.

  private all<T>(query: string): T[] {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'board'").get() ? (this.db.prepare(query).all() as T[]) : []
  }
  count(table: string) { return this.all<{ c: number }>(`SELECT count(*) AS c FROM ${table}`)[0]?.c ?? 0 }
  members() { return this.all<{ id: string }>('SELECT id FROM members ORDER BY rowid').map(({ id }) => id) }
  last() { return this.all<{ last: number }>('SELECT last FROM board')[0]?.last ?? 0 }
  characters() { return this.all<{ characters: number }>('SELECT characters FROM board')[0]?.characters ?? 0 }
}
