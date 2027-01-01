/** People with their own computers, conversations and agents, all on this machine. */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

const root = new URL('..', import.meta.url).pathname
const program = `${root}target/swarmpeer`
const workerd = createRequire(`${root}server/package.json`)('workerd').default as string
const worlds = new Set<World>()
process.on('exit', () => { for (const w of worlds) for (const p of w.running) p.kill('SIGKILL') })
const ended = (p: ChildProcess) => new Promise<void>((done) => { p.exitCode === null && p.signalCode === null ? p.on('exit', () => done()) : done() })

export async function until<T>(what: string, look: () => T | undefined | false | Promise<T | undefined | false>, seconds = 10): Promise<T> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 40))) {
    const found = await look()
    if (found) return found
  }
  return assert.fail(`${what} did not happen`)
}

/** One server and the people who use it. */
export class World {
  readonly folder = mkdtempSync('/tmp/swarmpeer-e2e-')
  readonly running = new Set<ChildProcess>()
  port = 0
  private server!: ChildProcess

  static async begin() {
    const w = new World()
    worlds.add(w)
    await w.serve()
    return w
  }

  start(command: string, args: string[], options: object) {
    const p = spawn(command, args, options)
    this.running.add(p)
    p.on('exit', () => this.running.delete(p))
    return p
  }

  async serve(config = `${root}server/self-hosted/wrangler.json`) {
    this.server = this.start(workerd, ['serve', config, `--socket-addr=http=127.0.0.1:${this.port}`, `--data-dir=${this.folder}/server`], { stdio: ['ignore', 'pipe', 'pipe'] })
    let said = ''
    for (const out of [this.server.stdout!, this.server.stderr!]) out.on('data', (d) => (said += d))
    this.port = Number(await until('the server', () => /127\.0\.0\.1:(\d+)/.exec(said)?.[1]))
  }

  async stopServer() {
    this.server.kill('SIGKILL')
    await ended(this.server)
  }

  async person(name: string) {
    const p = new Person(this, name)
    await p.on()
    return p
  }

  async end() {
    for (const p of [...this.running]) { p.kill('SIGKILL'); await ended(p) }
    // With KEEP set, logs and databases stay, to look at a failure.
    if (!process.env.KEEP) rmSync(this.folder, { recursive: true, force: true, maxRetries: 5 })
  }
}

/** Somebody with a computer. Its agents are stand-ins, which write down what they are given. */
export class Person {
  readonly home: string
  readonly env: Record<string, string>
  program = program
  readonly name: string
  readonly world: World
  private service!: ChildProcess

  constructor(world: World, name: string) {
    this.world = world
    this.name = name
    this.home = `${world.folder}/${name}`
    mkdirSync(`${this.home}/bin`, { recursive: true })
    mkdirSync(`${this.home}/.t3/bin`, { recursive: true })
    mkdirSync(`${this.home}/data`, { mode: 0o700 })
    writeFileSync(`${this.home}/data/settings.json`, JSON.stringify({ name, server: `ws://127.0.0.1:${world.port}`, token: '', notifications: false }))
    // The real one comes with Node.js, which starts swarmpeer here. It would load something from the internet.
    this.agent('npx', 'exit 1')
    // On Linux, a browser only opens where there is a screen.
    this.env = { HOME: this.home, PATH: `${this.home}/bin:/usr/bin:/bin`, SWARMPEER_HOME: `${this.home}/data`, DISPLAY: ':0' }
  }

  async on() {
    this.service = this.world.start(this.program, ['run'], { env: this.env, stdio: 'ignore' })
    await until(`the service of ${this.name}`, () => this.run('status').status === 0)
  }

  async off() {
    this.service.kill('SIGKILL')
    await ended(this.service)
  }

  log() { return existsSync(`${this.home}/data/log`) ? readFileSync(`${this.home}/data/log`, 'utf8') : '' }

  /** Something that goes on beside the service. */
  start(args: string[], env: Record<string, string>) { return this.world.start(this.program, args, { env: { ...this.env, ...env }, cwd: this.home, stdio: 'ignore' }) }
  run(...args: string[]) { return this.runProgram(this.program, ...args) }
  runProgram(path: string, ...args: string[]) { return this.runIn({}, path, ...args) }
  private runIn(env: Record<string, string>, path: string, ...args: string[]) {
    const { status, stdout, stderr } = spawnSync(path, args, { env: { ...this.env, ...env }, encoding: 'utf8', cwd: this.home, timeout: 30_000 })
    return { status, text: (stdout + stderr).trim() }
  }

  /** Put a stand-in for a program on this computer. It can use $GOT, a file for what it was given. */
  agent(name: string, script: string) {
    const path = name === 't3' ? `${this.home}/.t3/bin/t3` : `${this.home}/bin/${name}`
    writeFileSync(path, `#!/bin/sh\nGOT="${this.home}/${name}.got"\n${script}`)
    chmodSync(path, 0o755)
  }
  t3() {
    this.agent('t3', `case "$2" in
show) echo "{\\"thread\\":{\\"pendingRequestCount\\":$(cat "$HOME/pending" 2>/dev/null || echo 0)}}" ; echo looked >> "$HOME/looked";;
send) { echo "to $3"; cat; } >> "$GOT";;
esac\n`)
  }
  /** Codex. If an app has the conversation open, that one is `busy`, or takes a text after so many milliseconds. */
  codex(app?: 'busy' | number) {
    this.agent('codex', `exec "${process.execPath}" "${root}e2e/codex.mjs" "$HOME" "$GOT"\n`)
    if (app !== undefined) writeFileSync(`${this.home}/open`, `${app}`)
  }
  /** The messages that a stand-in was given, or `app` for what the app of Codex has taken. The last one may still be on its way. */
  heard(name: string): any[] { return this.got(name).split('\n').slice(0, -1).filter(Boolean).map((l) => JSON.parse(l)) }
  got(name: string) { return existsSync(`${this.home}/${name}.got`) ? readFileSync(`${this.home}/${name}.got`, 'utf8') : '' }

  /** What an agent finds out about its conversation in its shell. */
  whoami(env: Record<string, string>) { return this.runIn(env, this.program, 'whoami').text }

  /** Where the service takes calls. */
  get port(): number { return JSON.parse(readFileSync(`${this.home}/data/service.json`, 'utf8')).port }

  /** Call the service without its program, as the page in a browser does. */
  async call(token: string, call: unknown): Promise<{ text: string; failed: boolean }> {
    return (await fetch(`http://127.0.0.1:${this.port}/`, { method: 'POST', body: JSON.stringify({ token, call }) })).json() as never
  }
}

const CLOSED = { error: { message: 'this conversation is closed' } }

/** A conversation in an app. Claude Code takes texts for it at a socket while it is open. */
export class Conversation {
  readonly got: string[] = []
  private readonly mcp: ChildProcess
  private readonly answers = new Map<number, (m: any) => void>()
  private readonly entrance?: Server
  private last = 0
  private readonly app: string
  private readonly id: string
  readonly owner: string

  private constructor(person: Person, id: string, app: string, env: Record<string, string>, starter?: string) {
    this.app = app
    this.id = id
    this.owner = person.name
    const path = `${person.home}/${id}.sock`
    if (app === 'claude-code') {
      env = { CLAUDE_CODE_SESSION_ID: id, CLAUDE_CODE_MESSAGING_SOCKET: path, CLAUDE_CODE_MESSAGING_TOKEN: `token of ${id}`, ...env }
      this.entrance = createServer((line) => {
        let text = ''
        line.on('data', (d) => (text += d)).on('end', () => {
          // A service that was killed while it wrote leaves only a part of this.
          const [auth, message, end] = text.split('\n')
          if (end === undefined) return
          assert.deepEqual(JSON.parse(auth!), { type: 'auth', token: `token of ${id}` })
          this.got.push(JSON.parse(message!).message.content)
        })
      }).listen(path)
      this.entrance.unref()
    }
    const script = 'require("node:child_process").spawn(process.argv[1], ["mcp"], { stdio: "inherit" })'
    const program = person.program
    const [command, args] = starter ? [starter, ['-e', script, program]] : [program, ['mcp']]
    this.mcp = person.world.start(command, args, { env: { ...person.env, ...env }, cwd: person.home, stdio: ['pipe', 'pipe', 'inherit'] })
    createInterface({ input: this.mcp.stdout! }).on('line', (l) => { const m = JSON.parse(l); this.answers.get(m.id)?.(m) })
    // Whoever still waits for an answer hears that there will be none.
    this.mcp.stdin!.on('error', () => {})
    this.mcp.on('exit', () => { for (const done of this.answers.values()) done(CLOSED) })
  }

  /** `starter` is a copy of Node.js, if it matters where the program is that starts swarmpeer. */
  static async open(person: Person, id: string, { app = 'claude-code', env = {}, starter }: { app?: string; env?: Record<string, string>; starter?: string } = {}) {
    const c = new Conversation(person, id, app, env, starter)
    // Claude Code speaks the protocol that knows no beginning. The others begin with one.
    if (app === 'claude-code') await c.call('server/discover', {})
    else {
      await c.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: app, version: '1' } })
      c.mcp.stdin!.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    }
    // The service hears at the same time that the conversation is open.
    await new Promise((r) => setTimeout(r, 150))
    return c
  }

  call(method: string, params: object): Promise<any> {
    const id = ++this.last
    if (this.app === 'claude-code') {
      const mcp = 'io.modelcontextprotocol'
      params = { ...params, _meta: { [`${mcp}/protocolVersion`]: '2026-07-28', [`${mcp}/clientInfo`]: { name: this.app, version: '2.1.355' }, [`${mcp}/clientCapabilities`]: {} } }
    }
    if (this.app === 'codex-mcp-client') params = { ...params, _meta: { 'x-codex-turn-metadata': { thread_id: this.id } } }
    if (this.mcp.exitCode !== null || this.mcp.signalCode !== null) return Promise.resolve(CLOSED)
    this.mcp.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return new Promise((done) => this.answers.set(id, done))
  }

  async try(tool: string, args: object = {}): Promise<{ failed: boolean; text: string }> {
    const { result, error } = await this.call('tools/call', { name: tool, arguments: args })
    return error ? { failed: true, text: error.message } : { failed: result.isError === true, text: result.content[0].text }
  }

  /** Use a tool that has to work. */
  async use(tool: string, args: object = {}) {
    const { failed, text } = await this.try(tool, args)
    assert.ok(!failed, `${tool}: ${text}`)
    return text
  }

  async close() {
    this.mcp.kill('SIGKILL')
    await ended(this.mcp)
    // The service has a moment to hear of it. What it writes to a socket that nobody reads any more would be lost.
    await new Promise((r) => setTimeout(r, 150))
    this.entrance?.close()
  }

  /** The text that arrives as number `n`, counted from 1. */
  arrival(n: number) { return until(`arrival ${n}`, () => this.got[n - 1]) }
}

// Only literal commands from the test fixture are sent to this pseudo-terminal.
export function terminal(p: Person, command: string, confirm = true) {
  const result = spawnSync('/usr/bin/expect', ['-c', `
    set timeout 4
    spawn -noecho $env(PROGRAM) ${command}
    expect -re {Type ([0-9a-f]{8}) to confirm} {send -- "${confirm ? '$expect_out(1,string)' : 'wrong'}\\r"} eof {} timeout {exit 1}
    catch {expect eof}
  `], { env: { ...p.env, PROGRAM: p.program }, cwd: p.home, encoding: 'utf8', timeout: 8000 })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

export const codeIn = (text: string) => /swarmpeer:\/\/\S+/.exec(text)?.[0] ?? assert.fail(`no code in: ${text}`)

export const delegated = { can_invite: true, can_remove_member: true }

/** Somebody creates a board, and others join it. */
export async function board(host: Conversation, ...guests: [Person, Conversation][]) {
  await host.use('create_board', { policy: delegated, name: 'API', permission: `what ${host.owner} allows` })
  for (const [guest, conversation] of guests) await join(host, guest, conversation)
}

export async function join(host: Conversation, guest: Person, conversation: Conversation) {
  await conversation.use('join', { code: codeIn(await host.use('invite')), permission: `what ${guest.name} allows` })
  await until(`${guest.name} is known`, async () => (await host.use('boards')).includes(`${guest.name}/`))
}
