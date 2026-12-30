import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'node:test'
import { Conversation, type Person, World, codeIn, join, until } from './people.ts'

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const any = <T>(from: T[]) => from[Math.floor(Math.random() * from.length)]!
/** Longer runs find more: CHAOS=600 is ten minutes. */
const LENGTH = Number(process.env.CHAOS ?? 12) * 1000

/** Kill services and the server at any moment, and start them again. */
async function kill(world: World, people: Person[], end: number) {
  let killed = 0
  for (; Date.now() < end; killed++) {
    await pause(Math.random() * 500)
    const p = any([...people, ...people, undefined])
    if (p) { await p.off(); await p.on() } else { await world.stopServer(); await world.serve() }
  }
  // All of them connect at once after a start.
  for (const p of people) { await p.off(); await p.on() }
  return killed
}

describe('chaos', { concurrency: true }, () => {
test('nothing that was accepted is lost, whatever is killed and whenever', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  // Handing over takes a moment, so that it can be interrupted. Two of these may write at the same time, and a shell writes
  // line by line.
  sato.agent('codex', '[ "$1" = queue ] || exit 0; sleep 0.1; for last; do :; done; printf "%s\\n=====\\n" "$last" > "$GOT.$$"; cat "$GOT.$$" >> "$GOT"\n')
  const [a, b] = [await Conversation.open(sato, 'a', { app: 'codex-mcp-client' }), await Conversation.open(tanaka, 'b')]
  await a.use('create_board', { name: 'API', permission: 'x', conversation: sato.whoami({ CODEX_THREAD_ID: 'thread-1' }) })
  await a.use('set_permission', { board: 'API', seat: 'codex', turns_per_day: 1_000_000 })
  await join(a, tanaka, b)

  const end = Date.now() + LENGTH
  const accepted: string[] = []
  const writing = (async () => {
    for (let i = 1; Date.now() < end; i++) {
      const { failed } = await b.try('post', { text: `job ${i}.` })
      if (!failed) accepted.push(`job ${i}.`)
      await pause(Math.random() * 100)
    }
  })()
  const [, killed] = await Promise.all([writing, kill(world, [sato, tanaka], end)])

  // After the last line is what somebody is still writing.
  const got = () => sato.got('codex').split('=====\n').slice(0, -1)
  await until('all of it', () => accepted.every((job) => got().some((text) => text.includes(`"${job}"`))), 20)
  // Some may come twice. A command that was running at the end of a service may even come through after the next
  // attempt. So each time, the agent hears what to do then.
  for (const text of got()) assert.ok(text.includes('If you have had one of these posts before'))
  const jobs = got().flatMap((text) => [...text.matchAll(/text: "(job \d+\.)"/g)].map(([, job]) => job!))
  assert.ok(accepted.length > 10 && killed > 5, `${accepted.length} posts, ${killed} kills`)
  t.diagnostic(`${accepted.length} posts, ${killed} kills, ${got().length} turns, ${jobs.length - new Set(jobs).size} came twice`)
})

test('whatever people do on their boards, and whatever is killed, they can go on together', { timeout: LENGTH + 90_000 }, async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const people = await Promise.all(['Sato', 'Tanaka', 'Ito'].map((name) => world.person(name)))
  const all = await Promise.all(people.flatMap((p) => ['a', 'b'].map(async (id) => ({ p, id, c: await Conversation.open(p, id), before: [] as Conversation[], read: [] as string[], isSure: true }))))
  const boards = ['API', 'Web']
  // This conversation stays on both boards, and nobody removes it.
  const host = all[0]!
  for (const name of boards) await host.c.use('create_board', { name, permission: 'x' })

  const end = Date.now() + LENGTH
  const codes = new Map(boards.map((board) => [board, [] as string[]]))
  const outcomes = new Map<string, number>()
  const live = async (one: (typeof all)[number], name: string) => {
    const permission = 'x'
    let missing = ''
    for (let i = 1; Date.now() < end; i++) {
      const [board, dice] = [missing || any(boards), Math.random()]
      if (dice < 0.03) {
        await one.c.close()
        one.before.push(one.c)
        one.c = await Conversation.open(one.p, one.id)
        continue
      }
      // Somebody gives them a code, or they try an old one.
      if (missing && dice < 0.5) {
        const { failed, text } = await any(all).c.try('invite', { board })
        if (!failed) codes.get(board)!.push(codeIn(text))
      }
      const [tool, args] = missing && dice < 0.6 ? ['join', { code: codes.get(board)!.at(dice < 0.5 ? -1 : -2) ?? 'none', permission }]
        : missing ? ['sit', { board, permission }]
        : dice < 0.75 ? ['post', { board, text: `${name} ${i}.${Math.random() < 0.1 ? ' long'.repeat(700) : ''}`, to: [`${any(people).name}/${any(['claude', 'claude2'])}`], needs_reply: Math.random() < 0.7 }]
        : dice < 0.95 ? ['read', { board }]
        : one !== host && dice < 0.98 ? ['leave', { board }]
        : ['remove_member', { board, name: any(['Tanaka', 'Ito']) }]
      const begun = Date.now()
      const { failed, text } = await one.c.try(tool, args)
      assert.ok(Date.now() - begun < 19_000, `${tool} took ${Date.now() - begun} ms`)
      if (tool === 'read') {
        one.read.push(text)
        // Nobody knows what the service has written down before it was killed.
        if (/did not answer/.test(text)) one.isSure = false
      }
      // Whoever is not on a board wants to get there.
      if (/no board called|not on the board/.test(text)) missing = board
      else if (/^The board|^This conversation is on|on the board already/.test(text)) missing = ''
      const outcome = `${tool}: ${text.replace(/".*?"|\d+/g, '…').slice(0, 60).replace(/\n[^]*/, '')}`
      outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1)
      await pause(Math.random() * 60)
    }
  }
  const [killed] = await Promise.all([kill(world, people, end), ...all.map((one) => live(one, `${one.p.name}-${one.id}`))])

  // Whoever is not on a board can come back at once.
  for (const board of boards) for (const { c } of all) {
    const { failed, text } = await c.try('sit', { board, permission: 'x' })
    if (text.startsWith('there is no board called')) assert.match(await c.use('join', { code: codeIn(await host.c.use('invite', { board })), permission: 'x' }), /^The board/)
    else assert.ok(!failed || text.startsWith('this conversation is on the board already'), text)
    await c.use('set_permission', { board, turns_per_day: 1_000_000 })
  }
  // Everybody reaches everybody.
  const heard = (one: (typeof all)[number]) => [...one.read, ...[...one.before, one.c].flatMap((c) => c.got)]
  for (const board of boards) for (const one of all) {
    const others = await until('the others', async () => {
      const { text } = await one.c.try('post', { board, text: 'x' })
      const names = text.startsWith('missing to') ? text.match(/[A-Z][a-z]+\/claude\d*/g)! : []
      return names.length === all.length - 1 && names
    })
    const text = `the last one of ${one.p.name}-${one.id} on ${board}.`
    await one.c.use('post', { board, text, to: others })
    await until(`"${text}" for everybody`, () => all.every((other) => other === one || heard(other).some((h) => h.includes(text))))
  }
  // Nobody has heard what was for somebody else.
  for (const one of all) for (const h of heard(one)) {
    const own = /You are ("[^"]*")\./.exec(h)?.[1]
    if (!own) continue
    for (const [, to] of h.matchAll(/^Post \d+ from "[^"]*" to (.*) \(/gm)) assert.ok(to!.includes(own), h)
  }
  // Nothing waits any more, and every computer has the same.
  const stored = people.map((p) => {
    const db = new DatabaseSync(`${p.home}/data/boards.db`, { readOnly: true })
    return (query: string) => db.prepare(query).all().map((row) => Object.values(row).join('|'))
  })
  const waiting = `SELECT 'not sent', text FROM posts WHERE n = 0 AND refused = ''
    UNION ALL SELECT h.stage, s.name || ' has not: ' || p.text FROM handovers h JOIN seats s ON s.id = h.seat JOIN posts p ON p.id = h.post WHERE h.stage <> 'handed' AND NOT s.gone`
  await until('everything', () => stored.every((rows) => !rows(waiting).length), 20).catch(() => assert.deepEqual(stored.map((rows) => rows(waiting)), [[], [], []]))
  // What a conversation is said to have, it has.
  for (const one of all) if (one.isSure) {
    const given = stored[people.indexOf(one.p)]!(`SELECT p.text FROM handovers h JOIN seats s ON s.id = h.seat JOIN posts p ON p.board = s.board AND p.id = h.post
      WHERE h.stage = 'handed' AND s.session = '${one.id}'`).map((text) => text.split('.')[0]!)
    const all = heard(one).join('\n')
    assert.deepEqual(given.filter((text) => !all.includes(`text: "${text}.`)), [], `${one.p.name}-${one.id}`)
  }
  for (const what of [
    'SELECT name, stage, leaves, invite FROM boards ORDER BY name',
    'SELECT board, id, name, since FROM members WHERE here ORDER BY board, id',
    "SELECT board, n, id, member, seat, receivers, re, answers, text, wants_reply FROM posts WHERE kind = 'message' AND n > 0 ORDER BY board, n",
  ]) for (const rows of stored) assert.deepEqual(rows(what), stored[0]!(what))
  assert.deepEqual(stored[0]!('SELECT name, stage, leaves, invite FROM boards ORDER BY name'), boards.map((name) => `${name}|open|0|`))
  t.diagnostic(`${stored[0]!("SELECT n FROM posts WHERE kind = 'message' AND n > 0").length} posts, ${killed} kills\n${[...outcomes].sort((x, y) => y[1] - x[1]).map(([what, times]) => `${times} × ${what}`).join('\n')}`)
})
})
