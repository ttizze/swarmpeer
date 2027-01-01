import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { test } from 'node:test'
import workerd from 'workerd'
import type { FromServer } from '../src/wire.ts'
import { Person, randomId } from './person.ts'

const here = (path: string) => new URL(path, import.meta.url).pathname

/** The built server, as somebody runs it on an own machine. */
async function serve(data: string) {
  const run = spawn(workerd.default, ['serve', here('../self-hosted/wrangler.json'), '--socket-addr=http=127.0.0.1:0', `--data-dir=${data}`])
  let said = ''
  const url = await new Promise<string>((found, failed) => {
    const listen = (chunk: Buffer) => {
      said += chunk
      const at = /http:\/\/127\.0\.0\.1:\d+/.exec(said)?.[0]
      if (at) found(at)
    }
    run.stdout.on('data', listen)
    run.stderr.on('data', listen)
    run.on('exit', () => failed(Error(said)))
  })
  return { url: new URL(url), stop: () => new Promise((done) => { run.on('exit', done); run.kill('SIGKILL') }) }
}

/** A computer with a real connection. */
async function connect(url: URL, board: string, person: Person) {
  const ws = new WebSocket(new URL(`/v1/boards/${board}`, url).href.replace('http', 'ws'))
  ws.onopen = () => ws.send(JSON.stringify(person.first()))
  ws.onmessage = ({ data }) => { for (const answer of person.take(JSON.parse(data) as FromServer)) ws.send(JSON.stringify(answer)) }
  return { ws, say: (...ms: object[]) => { for (const m of ms) ws.send(JSON.stringify(m)) } }
}

async function until(what: string, isTrue: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (isTrue()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.fail(`${what} did not happen`)
}

test('the built server works in the real runtime, also after it was killed', async (t) => {
  const data = await mkdtemp('/tmp/swarmpeer-')
  let server = await serve(data)
  t.after(async () => { await server.stop(); await rm(data, { recursive: true }) })
  assert.equal((await fetch(server.url)).status, 200)
  const board = randomId()
  assert.equal((await fetch(new URL(`/v1/boards/${board}`, server.url))).status, 426)

  const [alice, bob] = [new Person('alice'), new Person('bob')]
  alice.creates()
  const a = await connect(server.url, board, alice)
  await until('the creation', () => alice.welcome)
  alice.outbox.push(randomId())
  a.say(...alice.next())
  await until('the receipt', () => alice.known.length === 1)
  const invite = randomId()
  a.say({ Invite: { id: invite, box: 'box' } })
  await until('the invitation', () => alice.heard.some((m) => 'Invited' in m))
  // The server was away, and so is Alice.
  await server.stop()
  server = await serve(data)
  bob.joins(invite)
  const b = await connect(server.url, board, bob)
  await until('what was there before', () => bob.known.length === 1)
  await connect(server.url, board, alice)
  await until('Alice', () => alice.members.includes(bob.id))
  bob.outbox.push(randomId())
  b.say(...bob.next())
  await until('the answer', () => alice.known.length === 2)
})

test('a partially used code and its revocation survive real server restarts', async t => {
  const data = await mkdtemp('/tmp/swarmpeer-')
  let server = await serve(data)
  t.after(async () => { await server.stop(); await rm(data, { recursive: true }) })
  const board = randomId(), id = randomId()
  const alice = new Person('alice')
  alice.creates()
  const owner = await connect(server.url, board, alice)
  await until('owner', () => alice.welcome)
  owner.say({ GroupInvite: { id, box: 'box', uses: '3' } })
  await until('invitation', () => alice.heard.some(m => 'Invited' in m))
  const join = async (person: Person) => {
    person.joins(id)
    await connect(server.url, board, person)
    await until('join decision', () => person.welcome || person.heard.some(m => 'Refused' in m))
    return person.welcome
  }
  const bob = new Person('bob')
  assert.ok(await join(bob))
  await server.stop()
  server = await serve(data)
  const again = await connect(server.url, board, alice)
  await until('owner reconnect', () => again.ws.readyState === WebSocket.OPEN && alice.welcome)
  again.say({ Invites: { id: randomId() } })
  await until('remaining uses', () => alice.heard.some(m => 'Invitations' in m && m.Invitations.active[0]?.remaining === 2))
  assert.ok(await join(new Person('guest')))
  again.say({ RevokeInvite: { id: randomId(), invite: id } })
  await until('revocation', () => alice.heard.some(m => 'Revoked' in m))
  await server.stop()
  server = await serve(data)
  assert.ok(!await join(new Person('late')))
  await connect(server.url, board, bob)
  await until('existing membership', () => bob.welcome)
})
