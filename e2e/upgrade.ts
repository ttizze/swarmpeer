// Explicit integration test. Pass a trusted, built pre-role release directory as the argument.
import assert from 'node:assert/strict'
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Conversation, Person, World, codeIn, terminal, until } from './people.ts'

const old = resolve(process.argv[2] ?? assert.fail('expected the old build directory'))
const current = new URL('..', import.meta.url).pathname
const bundle = 'server/.cloudflare/output/v1/workers/default/bundle/index.js'
const config = 'server/self-hosted/wrangler.json'

for (const evidence of ['verified', 'unknown', 'departed']) test('upgrade with creation evidence ' + evidence, async t => {
  const w = new World()
  t.after(() => w.end())
  await w.serve(resolve(old, config))
  const p = new Person(w, 'Sato'), q = new Person(w, 'Tanaka')
  const updated = p.program
  p.program = q.program = resolve(old, 'target/swarmpeer')
  await p.on()
  await q.on()
  const a = await Conversation.open(p, 'a'), b = await Conversation.open(q, 'b')
  await a.use('create_board', { name: 'API', permission: 'original' })

  // Take the independent server-side snapshot before a second person has ever joined.
  const dir = w.folder + '/server'
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(f => /[0-9a-f]{64}\.sqlite$/.test(f))
  assert.equal(files.length, 1)
  const local = new DatabaseSync(p.home + '/data/boards.db', { readOnly: true })
  const object = String(local.prepare('SELECT id FROM boards').get()!.id)
  local.close()
  const db = new DatabaseSync(resolve(dir, files[0]!), { readOnly: true })
  assert.equal(db.prepare("SELECT count(*) AS n FROM pragma_table_info('board') WHERE name='creator'").get()!.n, 0)
  const rows = db.prepare('SELECT id FROM members').all()
  db.close()
  assert.equal(rows.length, 1)
  const original = rows[0]!.id
  await b.use('join', { code: codeIn(await a.use('invite')), permission: 'guest' })
  await until('original seats', async () => (await a.use('boards')).includes('Tanaka/claude'))
  await a.use('post', { text: 'prior history', needs_reply: false })
  const pending = codeIn(await b.use('invite'))
  const issuedByOwner = codeIn(await a.use('invite'))
  if (evidence === 'departed') {
    await a.use('leave')
    await until('creator left', async () => !(await b.use('boards')).includes('Sato/claude'))
  }
  await Promise.all([a.close(), b.close()])
  await p.off()
  await q.off()
  if (evidence === 'verified') {
    // Client-first rollout. The old Welcome has no role field.
    q.program = updated
    await q.on()
    const early = await Conversation.open(q, 'b')
    assert.match(await early.use('post', { text: 'new client on old server', needs_reply: false }), /^Posted/)
    await early.close()
    await q.off()
  }
  await w.stopServer()

  const settings = JSON.parse(readFileSync(resolve(current, config), 'utf8'))
  copyFileSync(resolve(current, bundle), w.folder + '/worker.js')
  settings.main = './worker.js'
  if (evidence !== 'unknown') settings.vars = { LEGACY_CREATORS: { [object]: original } }
  writeFileSync(w.folder + '/wrangler.json', JSON.stringify(settings))
  await w.serve(w.folder + '/wrangler.json')
  if (evidence === 'verified') {
    // Server-first rollout. The old client must tolerate the extra Welcome field.
    await p.on()
    const late = await Conversation.open(p, 'a')
    assert.match(await late.use('post', { text: 'old client on new server', needs_reply: false }), /^Posted/)
    await late.close()
    await p.off()
  }
  p.program = q.program = updated
  await p.on()
  await q.on()
  const owner = await Conversation.open(p, 'a'), member = await Conversation.open(q, 'b')
  await until('old history', async () => (await member.use('read', { before: 99 })).includes('prior history'))
  assert.match(await member.use('boards'), /Board role: Member/)
  assert.match(await member.use('boards'), /Your claude may do this: guest/)
  assert.match((await member.try('invite')).text, /role forbids/)
  assert.match((await member.try('remove_member', { name: 'Sato' })).text, /role forbids/)
  if (evidence !== 'departed') {
    await member.use('post', { text: 'after upgrade' })
    assert.match(await owner.arrival(1), /after upgrade/)
    await owner.use('post', { text: 'reply', needs_reply: false })
    await until('auto reply', async () => (await member.use('read', { before: 99 })).includes('reply'))
  }
  const guest = await Conversation.open(await w.person('Ito'), 'c')
  await guest.use('join', { code: pending, permission: 'guest' })
  await until('legacy code accepted', async () => (await member.use('boards')).includes('Ito/claude'))
  const next = await Conversation.open(await w.person('Mori'), 'd')
  assert.match((await next.try('join', { code: pending, permission: 'guest' })).text, /invitation does not work/)
  const invited = await Conversation.open(await w.person('Arai'), 'e')
  const oldCode = await invited.try('join', { code: issuedByOwner, permission: 'guest' })
  assert.equal(oldCode.failed, evidence === 'departed')
  if (evidence === 'verified') {
    assert.match(await owner.use('boards'), /Board role: Admin/)
    await next.use('join', { code: codeIn(await owner.use('invite')), permission: 'guest' })
    await until('new guest', async () => (await owner.use('boards')).includes('Mori/claude'))
    await owner.use('remove_member', { name: 'Mori' })
    await until('removed', async () => (await next.use('boards')).includes('over:'))
  } else if (evidence === 'unknown') {
    assert.match(await owner.use('boards'), /Board role: Member/)
    assert.match((await owner.try('invite')).text, /role forbids/)
    assert.match((await owner.try('remove_member', { name: 'Tanaka' })).text, /role forbids/)
  } else assert.match(await owner.use('boards'), /over:/)
})

test('old server cannot acknowledge member invitations', async t => {
  const w = new World()
  t.after(() => w.end())
  await w.serve(resolve(old, config))
  const p = await w.person('Sato')
  const a = await Conversation.open(p, 'a')
  const result = await a.use('create_board', { name: 'API', permission: 'work', member_can_invite: true, policy: { can_invite: true } })
  assert.match(result, /server did not enable/)
  assert.match(await a.use('boards'), /member_can_invite: false/)
  if (process.platform === 'darwin') assert.match(terminal(p, 'invitations API on'), /supports this setting/)
  const member = await Conversation.open(await w.person('Tanaka'), 'b')
  await member.use('join', { code: codeIn(await a.use('invite')), permission: 'guest', policy: { can_invite: true } })
  assert.match((await member.try('invite')).text, /role forbids/)
})

test('a legacy client can issue a code only while the server allows members to invite', { skip: process.platform !== 'darwin' }, async t => {
  const w = await World.begin()
  t.after(() => w.end())
  const p = await w.person('Sato'), q = new Person(w, 'Tanaka')
  q.program = resolve(old, 'target/swarmpeer')
  await q.on()
  const a = await Conversation.open(p, 'a'), b = await Conversation.open(q, 'b')
  await a.use('create_board', { name: 'API', permission: 'work', member_can_invite: true, policy: { can_invite: true } })
  await b.use('join', { code: codeIn(await a.use('invite')), permission: 'guest' })
  const valid = codeIn(await b.use('invite'))
  assert.match(terminal(p, 'invitations API off'), /member_can_invite: false/)
  assert.equal((await b.try('invite')).failed, true)
  assert.match(await b.use('post', { text: 'old connection still works', needs_reply: false }), /^Posted/)
  const guest = await Conversation.open(await w.person('Ito'), 'c')
  await guest.use('join', { code: valid, permission: 'guest' })
  assert.match(await guest.use('boards'), /member_can_invite: false/)
})
