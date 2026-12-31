import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Person, randomId } from './person.ts'
import { Clock, type Line, Server, limits } from './simulated.ts'

const DAY = 86_400_000
const last = <T>(xs: T[]) => xs.at(-1)

/** Deliver everything in both directions until nothing is on its way. */
async function settle(server: Server, pairs: Iterable<[Person, Line]>) {
  const all = [...pairs]
  for (let busy = true; busy; ) {
    busy = false
    for (const [person, line] of all) {
      while (line.toServer.length || line.toClient.length) {
        busy = true
        if (line.toServer.length) await server.handle(line)
        const m = line.toClient.shift()
        if (m) line.toServer.push(...person.take(m))
      }
    }
  }
}

async function connected(server: Server, person: Person) {
  const line = server.connect(person.first())
  await settle(server, [[person, line]])
  return line
}

async function founded(env = {}) {
  const server = new Server(new Clock(), env)
  const alice = new Person('alice')
  alice.creates()
  return { server, alice, line: await connected(server, alice) }
}

/** Another person joins with an invitation, as on real computers. */
async function joined(server: Server, host: Person, line: Line, name: string) {
  const guest = new Person(name)
  const invite = randomId()
  line.toServer.push({ Invite: { id: invite, box: `for-${name}` } })
  await settle(server, [[host, line]])
  assert.deepEqual(last(host.heard), { Invited: { id: invite } })
  guest.joins(invite)
  const own = await connected(server, guest)
  assert.deepEqual(guest.heard[0], { Joined: { box: `for-${name}` } })
  return { guest, line: own, invite }
}

async function write(server: Server, person: Person, line: Line, others: [Person, Line][] = []) {
  person.outbox.push(randomId())
  line.toServer.push(...person.next())
  await settle(server, [[person, line], ...others])
}

test('everybody gets everything, also from before, and a repeated post keeps its number', async () => {
  const { server, alice, line } = await founded()
  await write(server, alice, line)
  const { guest: bob, line: bobs } = await joined(server, alice, line, 'bob')
  assert.deepEqual(bob.known.map((p) => p.n), [1])
  await write(server, bob, bobs, [[alice, line]])
  const again = { Post: { id: alice.known[1]!.id, box: 'again' } }
  bobs.toServer.push(again)
  await settle(server, [[bob, bobs], [alice, line]])
  assert.deepEqual(last(bob.heard), { Accepted: { id: again.Post.id, n: 2 } })
  assert.deepEqual([alice.known, bob.known].map((k) => k.map((p) => p.n)), [[1, 2], [1, 2]])
  assert.equal(server.count('posts'), 2)
  // A computer that has lost everything but its secret gets its own posts back too.
  Object.assign(bob, { after: 0, known: [] })
  await connected(server, bob)
  assert.deepEqual(bob.known.map((p) => p.n), [1, 2])
})

test('nobody but members gets anywhere', async () => {
  const { server, alice } = await founded()
  // The program finds out the same ID, as `app/wire_tests.blood` says.
  const known = new Server(new Clock())
  known.connect({ Create: { secret: 'secret', token: '' } })
  await known.handle(known.lines[0]!)
  assert.deepEqual(known.members(), ['2bb80d537b1da3e38bd30361aa855686'])
  const refused = async (...ms: Line['toServer']) => {
    const line = server.connect(...ms)
    while (line.toServer.length) await server.handle(line)
    const m = last(line.toClient)
    return m && 'Refused' in m ? m.Refused.why : m
  }
  const eve = new Person('eve')
  assert.equal(await refused(eve.first()), 'NotMember')
  assert.equal(await refused({ Hello: { secret: alice.id, after: 0 } }), 'NotMember')
  assert.equal(await refused({ Create: { secret: eve.secret, token: '' } }), 'NotMember')
  assert.equal(await refused({ Join: { invite: randomId(), secret: eve.secret } }), 'UnknownInvite')
  for (const m of [{ Post: { id: randomId(), box: 'x' } }, { Ack: { n: 0 } }, { Remove: { member: alice.id } }, { Invite: { id: randomId(), box: '' } }]) assert.equal(await refused(m), 'NotMember')
  for (const m of [null, 5, 'Hello', {}, { Hello: 5 }, { Hello: { secret: 1 } }]) assert.ok(['BadMessage', 'NotMember'].includes(await refused(m as never) as string), JSON.stringify(m))
})

test('an invitation is for the first who comes, also if the answer gets lost', async () => {
  const { server, alice, line } = await founded()
  const { guest: bob, invite } = await joined(server, alice, line, 'bob')
  const eve = new Person('eve')
  const attempt = async (person: Person) => {
    person.joins(invite)
    person.heard.length = 0
    await connected(server, person)
    return person.heard[0]
  }
  assert.deepEqual(await attempt(eve), { Refused: { why: 'UnknownInvite', id: invite } })
  assert.deepEqual(await attempt(bob), { Joined: { box: 'for-bob' } })
  const unused = randomId()
  line.toServer.push({ Invite: { id: unused, box: '' } })
  await settle(server, [[alice, line]])
  await server.pass(DAY + 1)
  assert.equal(server.count('invites'), 0)
  eve.joins(unused)
  await connected(server, eve)
  assert.deepEqual(last(eve.heard), { Refused: { why: 'UnknownInvite', id: unused } })
})

test('an invitation is used up by whoever joins, and those of somebody who was removed are gone', async () => {
  const { server, alice, line } = await founded()
  const { guest: bob } = await joined(server, alice, line, 'bob')
  const [eve, mallory] = [new Person('eve'), new Person('mallory')]
  const invite = async (host: Person, own: Line) => {
    const id = randomId()
    own.toServer.push({ Invite: { id, box: 'box' } })
    await settle(server, [[host, own]])
    return id
  }
  // Bob is on the board already, but the code is still for one person only.
  const second = await invite(alice, line)
  bob.joins(second)
  const again = await connected(server, bob)
  assert.ok(last(bob.heard.filter((m) => 'Joined' in m)))
  eve.joins(second)
  await connected(server, eve)
  assert.deepEqual(last(eve.heard), { Refused: { why: 'UnknownInvite', id: second } })
  // Bob keeps a code for later, and is removed. Alice's own one still works.
  const [his, hers] = [await invite(bob, again), await invite(alice, line)]
  line.toServer.push({ Remove: { member: bob.id } })
  await settle(server, [[alice, line], [bob, again]])
  bob.joins(his)
  await connected(server, bob)
  assert.deepEqual(last(bob.heard), { Refused: { why: 'UnknownInvite', id: his } })
  mallory.joins(hers)
  await connected(server, mallory)
  assert.ok(mallory.welcome)
  // However many codes nobody has used, there can always be another one. The oldest one goes for it.
  const codes: string[] = []
  for (let i = 0; i <= limits.invites; i++) codes.push(await invite(alice, line))
  for (const [code, works] of [[codes[0]!, false], [codes[1]!, true], [codes.at(-1)!, true]] as const) {
    const guest = new Person('guest')
    guest.joins(code)
    await connected(server, guest)
    assert.equal(guest.welcome, works)
  }
})

test('who was removed or has left is out at once, and the last one ends the board', async () => {
  const { server, alice, line } = await founded()
  const { guest: bob, line: bobs } = await joined(server, alice, line, 'bob')
  const { guest: carol, line: carols } = await joined(server, alice, line, 'carol')
  // Everybody can do this, so a board does not depend on one computer.
  carols.toServer.push({ Remove: { member: alice.id } })
  await settle(server, [[carol, carols], [bob, bobs]])
  assert.equal(line.code, 4003)
  assert.deepEqual([bob.members, carol.members], [[bob.id, carol.id], [bob.id, carol.id]])
  await connected(server, alice)
  assert.deepEqual(last(alice.heard), { Refused: { why: 'NotMember', id: '' } })
  // The invitation that brought somebody does not bring them back.
  const { guest: dave, line: daves, invite } = await joined(server, bob, bobs, 'dave')
  bobs.toServer.push({ Remove: { member: dave.id } })
  await settle(server, [[bob, bobs], [carol, carols], [dave, daves]])
  dave.joins(invite)
  await connected(server, dave)
  assert.deepEqual(last(dave.heard), { Refused: { why: 'UnknownInvite', id: invite } })
  bobs.toServer.push({ Remove: { member: bob.id } })
  await settle(server, [[bob, bobs], [carol, carols]])
  carols.toServer.push({ Remove: { member: carol.id } })
  await settle(server, [[carol, carols]])
  await connected(server, carol)
  assert.deepEqual(last(carol.heard), { Refused: { why: 'UnknownBoard', id: '' } })
})

test('a board that is full loses its oldest posts, and one that nobody uses ends', async (t) => {
  const { server, alice, line } = await founded()
  const before = limits.characters
  t.after(() => { limits.characters = before })
  limits.characters = 3 * ('box-'.length + 32 + limits.row)
  for (let i = 0; i < 4; i++) await write(server, alice, line)
  const { guest: bob } = await joined(server, alice, line, 'bob')
  assert.deepEqual(bob.known.map((p) => p.n), [4])
  assert.deepEqual(bob.heard[1], { Welcome: { first: 4, members: [alice.id, bob.id] } })
  // Posts without anything in them count too, and a large one makes room for itself.
  const say = async (box: string) => { line.toServer.push({ Post: { id: randomId(), box } }); await settle(server, [[alice, line]]) }
  for (let i = 0; i < 5000; i++) await say('')
  assert.ok(server.count('posts') <= limits.characters / limits.row)
  limits.characters = 5000 * limits.row
  for (let i = 0; i < 5000; i++) await say('')
  await say('x'.repeat(limits.box))
  assert.ok(server.characters() <= limits.characters)
  assert.equal(server.characters(), server.db.prepare(`SELECT sum(length(box) + ${limits.row}) AS c FROM posts`).get()!.c)
  for (const box of ['x'.repeat(limits.box + 1), 'a b', '𠮷']) {
    await say(box)
    assert.equal((last(alice.heard) as { Refused: { why: string } }).Refused.why, 'BadMessage')
  }
  for (const own of [...server.lines]) server.cut(own)
  await server.pass(181 * DAY)
  await connected(server, alice)
  assert.deepEqual(last(alice.heard), { Refused: { why: 'UnknownBoard', id: '' } })
})

test('a place of its own may ask for a token before it creates boards', async () => {
  const server = new Server(new Clock(), { CREATE_TOKEN: 'right' })
  const alice = new Person('alice')
  for (const token of ['wrong', 'right']) {
    alice.creates(token)
    await connected(server, alice)
  }
  assert.deepEqual(alice.heard[0], { Refused: { why: 'NotMember', id: '' } })
  assert.ok(alice.welcome)
})

/** Small and good enough for tests. */
const dice = (seed: number) => () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0) >>> 0) / 2 ** 32

test('whatever is cut, delayed or changed: every member has every post once and in order, and nobody else gets more', async () => {
  // More of them can run at the same time in parts, like SEEDS=301-2000.
  const [from, to] = (process.env.SEEDS ?? '1-300').split('-').map(Number)
  for (let seed = from!; seed <= to!; seed++) {
    const roll = dice(seed)
    const pick = <T>(xs: T[]) => xs[Math.floor(roll() * xs.length)]!
    const server = new Server(new Clock())
    const people = ['alice', 'bob', 'carol', 'dave'].map((name) => new Person(name))
    people[0]!.creates()
    const lines = new Map<Person, Line>()
    /** The last post at the moment when the server removed somebody. */
    const gone = new Map<string, number>()
    // What takes time in the server lets others come in between.
    const deliver = async (...some: Line[]) => {
      const [before, last] = [server.members(), server.last()]
      await Promise.all(some.map((line) => server.handle(line)))
      const now = server.members()
      for (const id of before) if (!now.includes(id)) gone.set(id, last)
      for (const id of now) gone.delete(id)
    }
    const step = async () => {
      const person = pick(people)
      const own = lines.get(person)
      const what = roll()
      // Sometimes a computer gives up a connection, and the server does not know.
      if (!own || own.readyState !== 1 || what < 0.01) lines.set(person, server.connect(person.first()))
      else if (what < 0.03) server.cut(pick(server.lines))
      else if (what < 0.04) server.sleep()
      else if (what < 0.05) await deliver(pick(server.lines))
      else if (what < 0.08) await deliver(own, pick([...lines.values()]))
      else if (what < 0.15) {
        person.outbox.push(randomId())
        if (person.outbox.length === 1) own.toServer.push(...person.next())
      } else if (what < 0.19 && person.welcome) {
        const guest = pick(people)
        if (!guest.out || guest.begin) return
        const invite = randomId()
        own.toServer.push({ Invite: { id: invite, box: 'box' } })
        guest.joins(invite)
        server.cut(lines.get(guest) ?? server.connect())
      } else if (what < 0.2 && person.welcome && person.members.length > 1) own.toServer.push({ Remove: { member: pick(person.members) } })
      else if (what < 0.6) await deliver(own)
      else {
        const m = own.toClient.shift()
        if (m) own.toServer.push(...person.take(m))
      }
    }
    for (let i = 0; i < 500; i++) await step()
    // In the end everybody is back and connected.
    for (const person of people) {
      server.cut(lines.get(person) ?? server.connect())
      lines.set(person, server.connect(person.first()))
    }
    await settle(server, lines)
    const numbers = Array.from({ length: server.last() }, (_, i) => i + 1)
    const members = new Set(server.members())
    for (const person of people) {
      const got = person.known.map((p) => p.n)
      assert.equal(new Set(got).size, got.length, `seed ${seed}: ${person.name} has nothing twice`)
      if (members.has(person.id)) {
        assert.deepEqual([...got].sort((a, b) => a - b), numbers, `seed ${seed}: ${person.name} has everything`)
        assert.equal(person.outbox.length, 0, `seed ${seed}: the posts of ${person.name} are all taken`)
        assert.deepEqual(person.members, [...members], `seed ${seed}: ${person.name} knows who is there`)
      } else if (gone.has(person.id)) assert.ok(got.every((n) => n <= gone.get(person.id)!), `seed ${seed}: ${person.name} got nothing after leaving`)
      // What others have written arrives in order.
      const foreign = person.heard.flatMap((m) => ('Posts' in m ? [m.Posts.posts.map((p) => p.n)] : []))
      for (const page of foreign) assert.deepEqual(page, [...page].sort((a, b) => a - b))
    }
    if (members.size) {
      assert.equal(server.count('posts'), numbers.length, `seed ${seed}: everything is kept`)
      assert.equal(server.count('(SELECT DISTINCT id FROM posts)'), numbers.length, `seed ${seed}: nothing is there twice`)
    }
  }
})

test('only opted-in members hear about connections and durable receipts, even across sleep', async () => {
  const { server, alice, line } = await founded()
  const { guest: bob, line: old } = await joined(server, alice, line, 'bob')
  const stranger = server.connect({ Hello: { secret: randomId(), after: 0, presence: true } })
  await server.handle(stranger)
  const watch = server.connect({ Hello: { secret: alice.secret, after: 0, presence: true } })
  await server.handle(watch)
  const state = () => watch.toClient.filter(m => 'Presence' in m).at(-1)!.Presence.peers.find(p => p.id === bob.id)
  assert.deepEqual(state(), { id: bob.id, online: true, acked: 0 })
  const alarm = server.alarm
  server.sleep()
  await server.pass(DAY - 1)
  assert.equal(server.alarm, alarm)
  await server.pass(1)
  assert.equal(watch.toClient.length, 2, 'no periodic snapshots')
  watch.toServer.push({ Post: { id: randomId(), box: 'sealed' } })
  await server.handle(watch)
  assert.equal(state()?.acked, 0, 'sending is not confirmation')
  watch.toClient.length = 0
  old.toServer.push({ Ack: { n: 2 } })
  await server.handle(old)
  assert.deepEqual(last(old.toClient), { Refused: { why: 'BadMessage', id: '' } })
  assert.ok(!watch.toClient.length)
  await settle(server, [[bob, old]])
  assert.deepEqual(state(), { id: bob.id, online: true, acked: 1 })
  assert.ok(!bob.heard.some(m => 'Presence' in m))
  old.toServer.push({ Ack: { n: 0 } }, { Ack: { n: 1 } })
  await server.handle(old)
  await server.handle(old)
  assert.equal(watch.toClient.length, 1)
  const next = server.connect({ Hello: { secret: bob.secret, after: 0, presence: true } })
  await server.handle(next)
  assert.equal(old.code, 4000)
  server.cut(old)
  assert.deepEqual(state(), { id: bob.id, online: true, acked: 1 })
  server.sleep()
  server.cut(next)
  assert.deepEqual(state(), { id: bob.id, online: false, acked: 1 })
  const back = server.connect({ Hello: { secret: bob.secret, after: 1, presence: true } })
  await server.handle(back)
  const before = back.toClient.length
  watch.toServer.push({ Remove: { member: bob.id } })
  await server.handle(watch)
  assert.equal(state(), undefined)
  assert.equal(back.toClient.length, before)
  assert.deepEqual(stranger.toClient, [{ Refused: { why: 'NotMember', id: '' } }])
})

test('upgrading a board leaves old offline receipts unknown until the member reconnects', async () => {
  const { server, alice, line } = await founded()
  const { guest, line: old } = await joined(server, alice, line, 'bob')
  await write(server, alice, line, [[guest, old]])
  server.cut(old)
  server.db.exec('ALTER TABLE members DROP COLUMN acked')
  server.sleep()
  const watch = server.connect({ Hello: { secret: alice.secret, after: 1, presence: true } })
  await server.handle(watch)
  const receipt = () => watch.toClient.filter(m => 'Presence' in m).at(-1)!.Presence.peers[1]!.acked
  assert.equal(receipt(), -1)
  await connected(server, guest)
  assert.equal(receipt(), 1)
})
