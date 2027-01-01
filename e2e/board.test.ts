import assert from 'node:assert/strict'
import { chmodSync, constants, copyFileSync, mkdirSync, renameSync } from 'node:fs'
import { createServer } from 'node:net'
import { describe, test } from 'node:test'
import { Conversation, delegated, World, board, codeIn, join, until } from './people.ts'

async function two(reverse = false) {
  const world = await World.begin()
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  const [a, b] = [await Conversation.open(sato, 'a'), await Conversation.open(tanaka, 'b')]
  if (reverse) await board(b, [sato, a])
  else await board(a, [tanaka, b])
  return { world, sato, tanaka, a, b }
}

// Each test has a world of its own, so they do not get in each other's way.
describe('boards', { concurrency: true }, () => {
test('a question reaches the open conversation, and its answer comes back', async (t) => {
  const { world, a, b } = await two()
  t.after(() => world.end())
  assert.match(await b.use('post', { text: 'いつ公開？\n"引用"' }), /^Posted as number \d+/)
  const question = await a.arrival(1)
  assert.match(question, /New on the board "API"\. Its members are "Sato", "Tanaka"\. You are "Sato\/claude"\./)
  assert.ok(question.includes('permission for this board: "what Sato allows"'))
  // What others write stays one JSON string, so that it cannot look like something else.
  assert.ok(question.includes('text: "いつ公開？\\n\\"引用\\""'))
  const re = Number(/re (\d+)/.exec(question)![1])
  await a.use('post', { text: '金曜です', re })
  assert.match(await b.arrival(1), /This is what you asked for[^]*text: "金曜です"/)
  await b.use('post', { text: 'thanks', re: re + 1 })
  await b.use('post', { text: 'for everybody to know', needs_reply: false })
  assert.match(await a.use('read'), /text: "thanks"[^]*text: "for everybody to know"/)
  assert.match(await a.use('read'), /Nothing new/)
  assert.equal(a.got.length, 1, 'nobody is woken for thanks and news')
})

test('nothing is lost while the server or a computer is away', async (t) => {
  const { world, sato, tanaka, a, b } = await two()
  t.after(() => world.end())
  await world.stopServer()
  assert.match(await b.use('post', { text: 'one' }), /^Saved/)
  await tanaka.off()
  await world.serve()
  await tanaka.on()
  assert.match(await a.arrival(1), /text: "one"/)
  await sato.off()
  await b.use('post', { text: 'two' })
  await b.use('post', { text: 'three' })
  await sato.on()
  // What waited comes together. The conversation has told the new service that it is open.
  const later = await until('the others', () => a.got.slice(1).join('\n').includes('text: "three"') && a.got.slice(1).join('\n'), 15)
  assert.ok(later.indexOf('text: "two"') < later.indexOf('text: "three"'))
  assert.equal(a.got.join('\n').split('text: "one"').length, 2, 'nothing comes twice')
})

test('whoever joins is there at once and reads everything, and only the creator can invite and remove', async (t) => {
  const { world, sato, tanaka, a, b } = await two()
  t.after(() => world.end())
  await a.use('post', { text: 'before', needs_reply: false })
  const ito = await world.person('Ito')
  const c = await Conversation.open(ito, 'c')
  assert.match((await b.try('invite')).text, /role forbids/)
  const code = codeIn(await a.use('invite'))
  await c.use('join', { code, permission: 'work' })
  await until('the others hear of it', () => [sato, tanaka].every((p) => p.log().includes('API: Ito joined.')))
  assert.ok(sato.log().includes('API: Tanaka joined.') && !tanaka.log().includes('Sato joined') && !ito.log().includes('joined'), 'who was there before is no news')
  await until('what was before', async () => (await c.use('read')).includes('text: "before"'))
  assert.equal(c.got.length, 0)
  assert.match((await c.try('post', { text: 'x' })).text, /missing to\. There are: "Sato\/claude", "Tanaka\/claude"/)
  await c.use('post', { text: 'for one', to: ['Tanaka'] })
  assert.match(await b.arrival(1), /from "Ito\/claude" to "Tanaka\/claude"[^]*for one/)
  assert.equal(a.got.length, 0)

  assert.match((await a.try('remove_member', { name: 'Mori' })).text, /nobody else on the board is called "Mori"/)
  assert.match((await c.try('remove_member', { name: 'Tanaka' })).text, /role forbids/)
  await ito.off()
  await b.use('post', { text: 'for Ito, who is away', to: ['Ito'] })
  assert.match(await a.use('remove_member', { name: 'Ito' }), /^"Ito" gets nothing any more/)
  assert.ok(!(await a.use('boards')).includes('Ito'))
  await ito.on()
  await until('Ito is out', async () => (await c.use('boards')).includes('"API": over: You are not on this board any more.'))
  await until('Sato hears of it', () => sato.log().includes('Ito is not on the board any more.'))
  await a.use('post', { text: 'without Ito', to: ['Tanaka'] })
  assert.match(await b.arrival(2), /members are "Sato", "Tanaka"\.[^]*without Ito/)
  assert.ok(!(await c.use('read', { board: 'API' })).includes('without Ito'))
  assert.equal(c.got.length, 0)
  // A used invitation does not work any more, but that changes nothing, and the next one does.
  assert.match((await c.try('join', { code, permission: 'x' })).text, /invitation does not work any more/)
  assert.match(await c.use('read', { board: 'API', before: 99 }), /The board is over\.[^]*text: "before"/)
  await join(a, ito, c)
  assert.match(await c.arrival(1), /You are "Ito\/claude"[^]*for Ito, who is away/)
  assert.match(await until('the rest', async () => { const text = await c.use('read'); return text.includes('without Ito') && text }), /text: "without Ito"/)
  await until('it is news that he is back', () => sato.log().includes('Ito is on the board again.'))

  // Leaving always works. The server hears of it as soon as it can, also from a service that has begun again.
  await world.stopServer()
  await b.use('leave')
  assert.match(tanaka.run('status').text, /"API": over: You have left the board\./)
  await tanaka.off()
  await world.serve()
  await tanaka.on()
  await until('Tanaka is gone', async () => !(await a.use('boards')).includes('Tanaka'), 20)
})

test('another conversation does not get the work of the one before', async (t) => {
  const { world, sato, a, b } = await two(true)
  t.after(() => world.end())
  await a.use('post', { text: 'a question of the old one' })
  const question = Number(/re (\d+)/.exec(await b.arrival(1))![1])
  await a.use('set_permission', { turns_per_day: 0 })
  await b.use('post', { text: 'work that has arrived' })
  await until('it waits', async () => (await a.use('boards')).includes('1 posts wait for your claude'))
  await sato.off()
  await b.use('post', { text: 'work that has not' })
  await b.use('remove_member', { name: 'Sato' })
  await sato.on()
  await until('Sato is out', async () => (await a.use('boards')).includes('over:'))
  const c = await Conversation.open(sato, 'c')
  await join(b, sato, c)
  await b.use('post', { text: 'an answer for the old one', re: question })
  await b.use('post', { text: 'for the new one', to: ['Sato/claude2'] })
  assert.match(await c.arrival(1), /You are "Sato\/claude2"[^]*for the new one/)
  assert.ok(!/old one|work that/.test(c.got.join()))
  assert.match(await c.use('read'), /work that has arrived[^]*work that has not[^]*an answer for the old one/, 'it can still look')
  // The one before can come back, under its own name, and gets what is for it.
  assert.equal(a.got.length, 0)
  await a.use('sit', { permission: 'x' })
  assert.match((await a.try('set_permission', { turns_per_day: 9 })).text, /cannot raise/)
  await until('Tanaka hears of it', async () => (await b.use('boards')).includes('"Sato/claude"'))
  await b.use('post', { text: 'for the old one again', to: ['Sato/claude'] })
  await until('the old seat can read again', async () => (await a.use('read', { before: 99 })).includes('for the old one again'))
  assert.equal(a.got.length, 0)
})

test('any text of 64 KB arrives', async (t) => {
  const { world, a, b } = await two()
  t.after(() => world.end())
  for (const letter of ['"', '\u0000', '\n']) await b.use('post', { text: `x${letter.repeat(65_534)}x`, needs_reply: false })
  const text = await until('the last one', async () => { const got = await a.use('read', { post: 5 }).catch(() => ''); return got.includes('Post 5') && got })
  assert.ok(text.includes(JSON.stringify(`x${'\n'.repeat(65_534)}x`)))
  assert.ok((await a.use('read', { post: 4 })).includes(JSON.stringify(`x${'\u0000'.repeat(65_534)}x`)))
  assert.match((await b.try('post', { text: 'x'.repeat(65_537), needs_reply: false })).text, /at most 65536 bytes/)
})

test('the page keeps its address, and without the service nobody else hears anything there', async (t) => {
  const { world, sato, a } = await two()
  t.after(() => world.end())
  const address = () => /http:\S+/.exec(sato.run('status').text)![0]
  const [before, { port }] = [address(), sato]
  await sato.off()
  await sato.on()
  assert.equal(address(), before, 'a bookmark still works')
  await sato.off()
  // Another program has the port now. The open conversation looks for the service every two seconds.
  const heard: string[] = []
  const listener = createServer((line) => line.on('data', (d) => heard.push(d.toString()))).listen(port, '127.0.0.1')
  t.after(() => listener.close())
  assert.match(sato.run('status').text, /service is not running/)
  assert.match((await a.try('boards')).text, /service is not running/)
  await new Promise((r) => setTimeout(r, 2500))
  assert.deepEqual(heard, [])
  // A browser may have told that program the address, so the old one does not show anything any more.
  await sato.on()
  assert.deepEqual(heard, [], 'also while it starts')
  assert.notEqual(sato.port, port)
  assert.deepEqual(await sato.call(before.split('#')[1]!, { View: { board: '', after: 0, before: 0 } }), { text: 'not allowed', failed: true })
  const after = address()
  await sato.off()
  await sato.on()
  assert.equal(address(), after)
  await sato.off()
  chmodSync(`${sato.home}/data`, 0o755)
  assert.match(sato.run('run').text, /other users of this computer can get into/)
})

test('an invitation works once, for one person', async (t) => {
  const { world, a } = await two()
  t.after(() => world.end())
  const code = codeIn(await a.use('invite'))
  const [ito, mori] = [await world.person('Ito'), await world.person('Mori')]
  const [c, d] = [await Conversation.open(ito, 'c'), await Conversation.open(mori, 'd')]
  assert.match((await a.try('join', { code, permission: 'x' })).text, /on the board "API" already/)
  assert.match((await c.try('join', { code: code.slice(0, -9), permission: 'x' })).text, /invitation is damaged/)
  assert.match(await c.use('join', { code, permission: 'x' }), /^The board "API" is open/)
  assert.match((await d.try('join', { code, permission: 'x' })).text, /invitation does not work any more/)
  await until('nothing of it stays', async () => await d.use('boards') === 'There are no boards yet.')
  assert.match(await a.use('boards'), /Ito\/claude/)
})

test('a browser shows the board, and its address allows nothing else', async (t) => {
  const { world, sato, a, b } = await two()
  t.after(() => world.end())
  for (const name of ['open', 'xdg-open']) sato.agent(name, 'echo "$@" >> "$GOT"\n')
  const address = sato.run('open').text
  assert.ok((await a.use('boards')).includes(address))
  assert.equal(await until('the browser', () => sato.got('open') || sato.got('xdg-open')), `${address}\n`)
  assert.match(await (await fetch(address)).text(), /<title>swarmpeer<\/title>/)
  const token = address.split('#')[1]!
  const look = async (board = '', after = 0, before = 0) => JSON.parse((await sato.call(token, { View: { board, after, before } })).text)
  for (let i = 1; i <= 70; i++) await b.use('post', { text: `<b>${i}</b>`, needs_reply: false })
  await b.use('post', { text: 'ok?' })
  await a.arrival(1)
  await a.use('ask_owner', { question: 'ok?' })
  const [board] = (await look()).boards
  assert.deepEqual({ ...board, id: '' }, { id: '', name: 'API', state: 'open', questions: ['claude: ok?'], people: [{ name: 'Sato', me: true, seats: ['claude'], status: '' }, { name: 'Tanaka', me: false, seats: ['claude'], status: 'online' }] })
  const latest = await look(board.id)
  assert.deepEqual([latest.posts.length, latest.older, latest.posts[58].text], [60, true, '<b>70</b>'])
  const { n, at, ...last } = latest.posts[59]
  assert.deepEqual(last, { from: 'Tanaka/claude', me: false, to: ['Sato/claude'], re: 0, text: 'ok?', wants_reply: true, by_owner: false })
  const older = await look(board.id, 0, latest.posts[0].n)
  assert.deepEqual([older.posts.length, older.older], [11, false])
  await world.stopServer()
  await a.use('post', { text: 'yes', re: n, answers: 1 })
  const news = await look(board.id, n)
  assert.deepEqual([news.posts, news.unsent.map((p: { text: string; re: number }) => [p.text, p.re])], [[], [['yes', n]]])
  assert.match(news.boards[0].state, /does not answer/)
  assert.deepEqual(news.boards[0].questions, [])
  assert.match((await a.try('invite')).text, /^Nothing has changed, because the server does not answer/)
  await world.serve()
  assert.match(await a.use('invite'), /swarmpeer:\/\/join\//)
  for (const [with_, call] of [[token, 'Status'], [token, 'Stop'], ['guessed', { View: { board: '', after: 0, before: 0 } }]] as const) assert.deepEqual(await sato.call(with_, call), { text: 'not allowed', failed: true })
})

test('an app that does not tell the conversation has its agent find out', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.codex(0)
  const [a, b] = [await Conversation.open(sato, 'thread-1', { app: 'codex-mcp-client' }), await Conversation.open(tanaka, 'b')]
  // Everything that is missing is asked for at once.
  const { failed, text } = await a.try('create_board', { name: 'API' })
  assert.ok(failed && /missing permission[^]*missing conversation[^]*\/swarmpeer whoami\n/.test(text), text)
  const conversation = sato.whoami({ CODEX_THREAD_ID: 'thread-1', CLAUDE_CODE_SESSION_ID: 'the one that started Codex' })
  assert.match(conversation, /^codex:thread-1 in \/.*\/Sato$/)
  assert.match((await a.try('create_board', { name: 'API', permission: 'x', conversation: 'codex:-rf in /' })).text, /exactly what the command printed/)
  assert.match((await a.try('create_board', { name: 'API', permission: 'x', conversation: 'codex:thread-1 in /nowhere' })).text, /there is no folder/)
  // An agent may not find it out. Then Codex itself tells enough.
  await a.use('create_board', { policy: delegated, name: 'API', permission: 'x', conversation: 'unknown' })
  await join(a, tanaka, b)
  await b.use('post', { text: 'for Codex' })
  const [got] = await until('Codex has it', () => sato.heard('app').length > 0 && sato.heard('app'))
  assert.ok(got!.threadId === 'thread-1' && got!.text.startsWith('[swarmpeer]') && got!.text.endsWith('text: "for Codex"'), got!.text)
})

test('an agent that is a part of an app is found there', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.codex(0)
  mkdirSync(`${sato.home}/app`)
  renameSync(`${sato.home}/bin/codex`, `${sato.home}/app/codex`)
  copyFileSync(process.execPath, `${sato.home}/app/node`, constants.COPYFILE_FICLONE)
  const [a, b] = [await Conversation.open(sato, 'thread-1', { app: 'codex-mcp-client', starter: `${sato.home}/app/node` }), await Conversation.open(tanaka, 'b')]
  await a.use('create_board', { policy: delegated, name: 'API', permission: 'x', conversation: sato.whoami({ CODEX_THREAD_ID: 'thread-1' }) })
  await join(a, tanaka, b)
  await b.use('post', { text: 'for the app' })
  await until('the app has it', () => sato.heard('app')[0]?.text.includes('for the app'))
})

test('a thread of T3 that waits for an answer is left alone', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.agent('t3', `case "$2" in
show) echo "{\\"thread\\":{\\"pendingRequestCount\\":$(cat "$HOME/pending")}}" ; echo looked >> "$HOME/looked";;
send) { echo "to $3"; cat; } >> "$GOT";;
esac\n`)
  const { writeFileSync, existsSync } = await import('node:fs')
  writeFileSync(`${sato.home}/pending`, '1')
  const [a, b] = [await Conversation.open(sato, 'a', { env: { T3CODE_THREAD_ID: 'thread-9' } }), await Conversation.open(tanaka, 'b')]
  await board(a, [tanaka, b])
  await b.use('post', { text: 'for T3' })
  await until('swarmpeer looks', () => existsSync(`${sato.home}/looked`))
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(sato.got('t3'), '')
  writeFileSync(`${sato.home}/pending`, '0')
  await sato.off()
  await sato.on()
  assert.match(await until('T3 has it', () => sato.got('t3').includes('for T3') && sato.got('t3')), /^to thread-9\n\[swarmpeer\]/)
  assert.equal(a.got.length, 0, 'T3 shows the conversation, so it is the way in')
})

test('a thread of T3 keeps its seat when the user gives it to another AI', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.agent('t3', `case "$2" in show) echo '{"thread":{"pendingRequestCount":0}}';; send) cat >> "$GOT";; esac\n`)
  const [a, b] = [await Conversation.open(sato, 'a', { env: { T3CODE_THREAD_ID: 'thread-9' } }), await Conversation.open(tanaka, 'b')]
  await board(a, [tanaka, b])
  await a.close()
  // T3 supplies its thread to Codex stdio. The new agent still has to register its own ID.
  for (const [app, variable] of [['codex-mcp-client', 'CODEX_THREAD_ID'], ['antigravity-client', 'ANTIGRAVITY_CONVERSATION_ID']] as const) {
    const c = await Conversation.open(sato, 'c', { app, env: app === 'codex-mcp-client' ? { T3CODE_THREAD_ID: 'thread-9' } : {} })
    await b.use('post', { text: `for ${app}` })
    const text = await until('T3 has it', () => sato.got('t3').includes(`for ${app}`) && sato.got('t3'))
    const re = Number([...text.matchAll(/seat "claude", re (\d+)/g)].at(-1)![1])
    const early = await c.try('post', { seat: 'claude', re, text: `from ${app}`, needs_reply: false })
    assert.equal(early.failed, app === 'codex-mcp-client')
    // To begin something by itself, it has to say who it is.
    assert.match((await c.try('post', { text: 'x' })).text, /not on the board/)
    assert.match(await c.use('sit', { conversation: sato.whoami({ T3CODE_THREAD_ID: 'thread-9', [variable]: 'c' }) }), /already, as claude/)
    if (app === 'codex-mcp-client') assert.match((await c.try('invite')).text, /original seat identity/)
    const again = await c.try('post', { text: 'x', needs_reply: false })
    if (again.failed) assert.match(again.text, /on the board as claude, pass that name as `seat`/)
    assert.equal(again.failed, app !== 'codex-mcp-client', 'Codex tells its conversation with each call')
    await c.close()
  }
  assert.match(await b.use('boards'), /"Sato\/claude"/)
  // Another thread is another conversation.
  const other = await Conversation.open(sato, 'd', { env: { T3CODE_THREAD_ID: 'thread-10' } })
  assert.match((await other.try('post', { seat: 'claude', text: 'x' })).text, /not on the board/)
})
})

test('other devices confirm the latest outgoing message independently of reading it', async (t) => {
  const { world, sato, tanaka, a, b } = await two()
  t.after(() => world.end())
  const status = () => sato.run('status').text
  const token = /http:\S+#(\S+)/.exec(status())![1]!
  const device = async () => JSON.parse((await sato.call(token, { View: { board: '', after: 0, before: 0 } })).text).boards[0].people.find((p: { me: boolean }) => !p.me).status
  await tanaka.off()
  await until('offline', async () => await device() === 'offline')
  const n = Number(/number (\d+)/.exec(await a.use('post', { text: 'while away', needs_reply: false }))![1])
  assert.equal(await device(), `offline · #${n} awaiting device confirmation`)
  const delivered = `#${n} delivered to device`
  await tanaka.on()
  await until('receipt', async () => await device() === `online · ${delivered}`)
  assert.ok((await a.use('boards')).includes(delivered))
  assert.ok((await a.use('read')).includes(delivered))
  assert.ok((await a.use('read', { post: n })).includes(delivered))
  assert.match(await b.use('read'), /while away/)
  await tanaka.off()
  await until('receipt remains', () => status().includes(`offline · ${delivered}`))
  await world.stopServer()
  await until('no connection', async () => await device() === `presence unknown · #${n} delivery unknown`)
  await world.serve()
  await until('receipt after server restart', () => status().includes(`offline · ${delivered}`), 20)
})
