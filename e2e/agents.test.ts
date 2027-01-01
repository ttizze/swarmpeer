import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { Conversation, delegated, type Person, World, board, codeIn, join, until } from './people.ts'

/** An agent that speaks ACP. It writes down what it hears, and what the test wants it to be able to do. */
const speaksAcp = (able: string, more = '', opens = '') => `
says() { printf '{"jsonrpc":"2.0","id":%s,%s}\\n' "$1" "$2"; }
while read -r line; do
  printf '%s\\n' "$line" >> "$GOT"
  id=\${line#*'"id":'}; id=\${id%%,*}
  case "$line" in
    *'"method":"initialize"'*) says "$id" '"result":{"protocolVersion":1,"agentCapabilities":${able}}';;
    *'"method":"session/new"'*) says "$id" '"result":{"sessionId":"fresh"}';;
    *'"method":"session/resume"'*|*'"method":"session/load"'*) ${opens}
      if [ -e "$HOME/forgotten" ]; then says "$id" '"error":{"code":-32002,"message":"Resource not found: saved"}'; else says "$id" '"result":{}'; fi;;
    *'"method":"session/prompt"'*) prompt=$id; ${more}
      says 77 '"method":"session/request_permission","params":{"options":[{"optionId":"always","kind":"allow_always"},{"optionId":"once","kind":"allow_once"}]}';;
    *'"id":77'*) while [ -e "$HOME/works" ]; do sleep 0.05; done
      says "$prompt" '"result":{"stopReason":"'"$(cat "$HOME/ends" 2>/dev/null || echo end_turn)"'"}';;
  esac
done
`
/** An agent starts its tools with the conversation: those that it is given, and those in its own settings, which have swarmpeer too. Then the conversation is open there. */
const startsItsTools = (program: string, app: string, env = '') => `seat=\${line#*'"SWARMPEER_SEAT","value":"'}; seat=\${seat%%'"'*}
      for given in "$seat" "$SWARMPEER_SEAT"; do
        { echo '{"jsonrpc":"2.0","id":0,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/clientInfo":{"name":"${app}"}}}}'; sleep 30; } |
          SWARMPEER_SEAT="$given" ${env} "${program}" mcp >/dev/null &
      done
      sleep 0.5`
const opensAsClaude = (program: string) => startsItsTools(program, 'claude-code', 'CLAUDE_CODE_SESSION_ID=a CLAUDE_CODE_MESSAGING_SOCKET="$HOME/a.sock" CLAUDE_CODE_MESSAGING_TOKEN=x')

async function withCopilot(able: string, more = '') {
  const world = await World.begin()
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.agent('copilot', speaksAcp(able, more))
  const [a, b] = [await Conversation.open(sato, 'a', { app: 'copilot-cli' }), await Conversation.open(tanaka, 'b')]
  await board(b)
  await a.use('join', { code: codeIn(await b.use('invite')), permission: 'x', conversation: sato.whoami({ COPILOT_AGENT_SESSION_ID: 'saved' }) })
  await until('joined', async () => (await b.use('boards')).includes('Sato/'))
  return { world, sato, tanaka, a, b }
}

// Each test has a world of its own, so they do not get in each other's way.
describe('agents', { concurrency: true }, () => {
test('an agent goes on with its closed conversation, with the tools and without asking', async (t) => {
  const { world, sato, a, b } = await withCopilot('{"sessionCapabilities":{"resume":{}}}')
  t.after(() => world.end())
  writeFileSync(`${sato.home}/works`, '')
  // As long as it may be open, nobody else writes to it.
  await b.use('post', { text: 'work for you' })
  await until('the owner hears of it', () => sato.log().includes('Posts wait for your copilot. Tell it to look at the board'))
  await a.close()
  const all = await until('the turn', () => sato.heard('copilot').some((m) => m.id === 77) && sato.heard('copilot'), 12)
  assert.deepEqual(all.map((m) => m.method ?? m.id), ['initialize', 'session/resume', 'session/prompt', 77])
  assert.equal(all[1].params.sessionId, 'saved')
  assert.equal(all[1].params.cwd.replace('/private', ''), sato.home)
  const [tools] = all[1].params.mcpServers
  assert.deepEqual([tools.name, tools.args, tools.env[0].name], ['swarmpeer', ['mcp'], 'SWARMPEER_SEAT'])
  assert.ok(all[2].params.prompt[0].text.includes('work for you'))
  assert.deepEqual(all[3].result, { outcome: { outcome: 'selected', optionId: 'once' } })
  // The agent answers with these tools, as the seat that it was started for.
  const working = await Conversation.open(sato, 'w', { app: 'copilot-cli', env: { SWARMPEER_SEAT: tools.env[0].value } })
  assert.match((await working.try('sit', { permission: 'more' })).text, /background turn/)
  await working.use('post', { text: 'done', re: Number(/re (\d+)/.exec(all[2].params.prompt[0].text)![1]) })
  assert.match(await b.arrival(1), /from "Sato\/copilot"[^]*text: "done"/)
  rmSync(`${sato.home}/works`)
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(sato.heard('copilot').length, all.length, 'it has answered, so nobody asks for that')
})

for (const [what, more] of [['ends', ''], ['dies', '[ -e "$HOME/asked" ] && exit 1; touch "$HOME/asked";']]) test(`an agent in the background that ends without an answer hears of that once, and if it ${what} then, its owner does`, async (t) => {
  const { world, sato, a, b } = await withCopilot('{"loadSession":true}', more)
  t.after(() => world.end())
  await a.close()
  await b.use('post', { text: 'what?' })
  await until('the owner hears of it', () => sato.log().includes('Your copilot has not answered post 3, and somebody waits for that.'), 12)
  const [first, second, ...others] = sato.heard('copilot').filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text)
  assert.match(first, /text: "what\?"\n\nYou work in the background here\. What you have started ends when you finish/)
  assert.match(second, /You have not answered post 3 on the board "API"/)
  assert.deepEqual(others, [])
  assert.ok(!sato.run('status').text.includes('posts wait for your copilot'), 'the work itself is done')
})

test('an agent that cannot go on gets the latest posts in a new conversation', async (t) => {
  const { world, sato, a, b } = await withCopilot('{}')
  t.after(() => world.end())
  await a.close()
  await b.use('post', { text: 'first', needs_reply: false })
  await b.use('post', { text: 'second' })
  const all = await until('the turn', () => sato.heard('copilot').some((m) => m.id === 77) && sato.heard('copilot'), 12)
  assert.equal(all[1].method, 'session/new')
  assert.equal(all[2].params.sessionId, 'fresh')
  assert.match(all[2].params.prompt[0].text, /You are in a new conversation\. These were the latest posts:[^]*text: "first"/)
})

test('a conversation that the app has forgotten begins again, and what the agent refuses does not keep the rest away', async (t) => {
  const { world, sato, a, b } = await withCopilot('{"loadSession":true}')
  t.after(() => world.end())
  writeFileSync(`${sato.home}/forgotten`, '')
  writeFileSync(`${sato.home}/ends`, 'refusal')
  await a.close()
  await b.use('post', { text: 'something odd' })
  await until('the owner hears of both', () => ['goes on in a new conversation', 'refused to go on with what has arrived'].every((news) => sato.log().includes(`Your copilot ${news}`)), 12)
  await b.use('post', { text: 'the next one' })
  const all = await until('the next one', () => sato.heard('copilot').filter((m) => m.method === 'session/prompt').length === 2 && sato.heard('copilot'), 12)
  assert.deepEqual(all.filter((m) => m.method === 'session/load').map((m) => m.params.sessionId), ['saved', 'fresh'], 'the seat belongs to the new one')
  assert.match(all.findLast((m) => m.method === 'session/prompt').params.prompt[0].text, /re \d+\.[^]*text: "the next one"/)
})

test('a turn that was interrupted goes on, and the agent always hears that it may have begun already', async (t) => {
  const { world, sato, a, b } = await withCopilot('{"loadSession":true}', '[ -e "$HOME/slept" ] || { touch "$HOME/slept"; sleep 60; };')
  t.after(() => world.end())
  await a.close()
  await b.use('post', { text: 'long work' })
  await until('the turn has begun', () => sato.got('copilot').includes('long work'), 12)
  await sato.off()
  await sato.on()
  const prompts = await until('the second turn', () => {
    const all = sato.heard('copilot').filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text)
    return all.length > 1 && all.slice(0, 2)
  }, 12)
  for (const prompt of prompts) assert.match(prompt, /If you have had one of these posts before[^]*text: "long work"/)
})

test('what does not reach an agent is tried again, and the owner hears why', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  // It hears nothing more while it still runs. Whoever writes to it then must not end with it.
  sato.agent('codex', 'read -r line; exec 0<&-; echo \'{"id":1,"result":{}}\'; sleep 0.3; echo "login expired" >&2; exit 1\n')
  const [a, b] = [await Conversation.open(sato, 'thread-1', { app: 'codex-mcp-client' }), await Conversation.open(tanaka, 'b')]
  await a.use('create_board', { policy: delegated, name: 'API', permission: 'x', conversation: sato.whoami({ CODEX_THREAD_ID: 'thread-1' }) })
  await join(a, tanaka, b)
  await b.use('post', { text: 'one' })
  await until('the owner hears why', () => sato.log().includes('did not reach your codex: its app could not go on with the conversation in the background (login expired)'))
  await b.use('post', { text: 'two' })
  sato.codex(0)
  const [got] = await until('both', () => sato.heard('app').length > 0 && sato.heard('app'))
  assert.match(got!.text, /text: "one"[^]*text: "two"/)
  assert.equal(sato.log().split('did not reach your codex').length, 2, 'the owner hears of it once')
})

test('Claude Code goes on with its closed conversation, although it is open there then', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.agent('npx', speaksAcp('{"loadSession":true}', '', opensAsClaude(sato.program)))
  const [a, b] = [await Conversation.open(sato, 'a'), await Conversation.open(tanaka, 'b')]
  await board(a, [tanaka, b])
  await a.close()
  await b.use('post', { text: 'work for you' })
  const all = await until('the turn', () => sato.heard('npx').some((m) => m.id === 77) && sato.heard('npx'), 12)
  assert.deepEqual(all.slice(0, 4).map((m) => m.method ?? m.id), ['initialize', 'session/load', 'session/prompt', 77])
  assert.match(all[2].params.prompt[0].text, /text: "work for you"\n\nYou work in the background here/)
})

async function withCodex(env: Record<string, string> = {}) {
  const world = await World.begin()
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.codex()
  const [a, b] = [await Conversation.open(sato, 'thread-1', { app: 'codex-mcp-client' }), await Conversation.open(tanaka, 'b')]
  await a.use('create_board', { policy: delegated, name: 'API', permission: 'x', conversation: sato.whoami({ CODEX_THREAD_ID: 'thread-1', ...env }) })
  await join(a, tanaka, b)
  return { world, sato, a, b }
}

test('Codex goes on with a conversation that nobody has open, and tries again if it could not', async (t) => {
  // Somebody has another Codex for work.
  const work = mkdtempSync('/tmp/swarmpeer work codex ')
  const { world, sato, b } = await withCodex({ CODEX_HOME: work })
  t.after(() => world.end().then(() => rmdirSync(work)))
  writeFileSync(`${sato.home}/limit`, '')
  await b.use('post', { text: 'work for you' })
  await until('the owner hears why', () => sato.log().includes('did not reach your codex: its app could not go on with the conversation in the background (You have hit your usage limit.)'))
  rmSync(`${sato.home}/limit`)
  const all = await until('it has worked, and has heard that it did not answer', () => sato.heard('codex').filter((m) => m.result).length === 2 && sato.heard('codex'), 15)
  const opens = ['initialize', 'thread/queue/list', 'thread/resume', 'turn/start']
  assert.deepEqual(all.map((m) => m.method ?? m.result), [...opens, ...opens, { decision: 'accept' }, 'turn/start', { decision: 'accept' }])
  const [open, first, second] = [all[6].params, all[7].params, all[9].params]
  assert.deepEqual([open.threadId, open.config['mcp_servers.swarmpeer'].args], ['thread-1', ['mcp']])
  assert.match(first.input[0].text, /text: "work for you"\n\nYou work in the background here/)
  assert.match(second.input[0].text, /You have not answered post 3/)
  assert.equal(readFileSync(`${sato.home}/codex-home`, 'utf8'), work)
  // It answers with the tools that it was given, as the seat that it works for.
  const working = await Conversation.open(sato, 'thread-1', { app: 'codex-mcp-client', env: { SWARMPEER_SEAT: open.config['mcp_servers.swarmpeer'].env.SWARMPEER_SEAT } })
  assert.match((await working.try('sit', { permission: 'more' })).text, /background turn/)
  await working.use('post', { text: 'done', re: 3 })
  assert.match(await b.arrival(1), /from "Sato\/codex"[^]*text: "done"/)
})

test('Codex does what an app has left in its queue once that app is closed, and what then has no answer comes again', async (t) => {
  const { world, sato, a, b } = await withCodex()
  t.after(() => world.end())
  const queue = () => JSON.parse(readFileSync(`${sato.home}/queue`, 'utf8')).map((item: { input: { text: string }[] }) => item.input[0]!.text) as string[]
  sato.codex('busy')
  writeFileSync(`${sato.home}/queue`, JSON.stringify([{ id: 'own', input: [{ type: 'text', text: 'from the user' }], clientUserMessageId: 'x' }]))
  await b.use('post', { text: 'work for you' })
  await until('it is in the queue', () => queue()[1]?.includes('text: "work for you"'))
  // It stays there, also for a service that has just begun.
  await sato.off()
  await sato.on()
  await until('Codex is asked for the conversation', () => sato.heard('codex').filter((m) => m.method === 'thread/resume').length === 2)
  assert.equal(queue().length, 2)
  rmSync(`${sato.home}/open`)
  await a.close()
  const worked = await until('all of it', () => sato.got('worked').includes('You have not answered post 3') && sato.got('worked'), 20)
  assert.match(worked, /^from the user\n\[swarmpeer\] New on the board[^]*?text: "work for you"\n\[swarmpeer\] New on the board[^]*?text: "work for you"\n\nYou work in the background here[^\n]*\n\[swarmpeer\] You have not answered post 3[^\n]*\n$/)
  assert.deepEqual(queue(), [])
})

for (const away of ['', ' while the service is away']) test(`a conversation that is closed${away} before it has answered goes on in the background`, async (t) => {
  const { world, sato, a, b } = await withCodex()
  t.after(() => world.end())
  sato.agent('npx', speaksAcp('{"loadSession":true}', '', opensAsClaude(sato.program)))
  const claude = await Conversation.open(sato, 'a')
  await claude.use('sit', { permission: 'y' })
  await until('the others know it', async () => (await b.use('boards')).includes('Sato/claude'))
  sato.codex('busy')
  await b.use('post', { text: 'work for both', to: ['Sato/codex', 'Sato/claude'] })
  await claude.arrival(1)
  await until('Codex has it in its queue', () => existsSync(`${sato.home}/queue`) && readFileSync(`${sato.home}/queue`, 'utf8').includes('work for both'))
  // Codex takes it at its very end, and Claude Code is closed while it works on it.
  if (away) await sato.off()
  writeFileSync(`${sato.home}/queue`, '[]')
  rmSync(`${sato.home}/open`)
  await Promise.all([a.close(), claude.close()])
  if (away) await sato.on()
  const texts = () => [sato.heard('npx').find((m) => m.method === 'session/prompt')?.params.prompt[0].text, sato.heard('codex').find((m) => m.method === 'turn/start')?.params.input[0].text]
  for (const text of await until('both go on', () => texts().every(Boolean) && texts(), 15)) assert.match(text, /If you have had one of these posts before[^]*text: "work for both"\n\nYou work in the background here/)
})

test('a conversation of the Antigravity app gets posts through the program that runs beside the app, and goes on without it once the app is closed', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.agent('language_server', 'printf "%s\\n" "$ANTIGRAVITY_LS_ADDRESS" "$@" >> "$GOT"\n')
  sato.agent('agy', `echo "$*" > "$HOME/agy.args"\n${speaksAcp('{"sessionCapabilities":{"resume":{}}}', '', startsItsTools(sato.program, 'antigravity-client'))}`)
  const app = sato.start(['sidecar'], { ANTIGRAVITY_LS_ADDRESS: 'the app', ANTIGRAVITY_AGENTAPI_EXE: `${sato.home}/bin/language_server` })
  const [a, b] = [await Conversation.open(sato, 'a', { app: 'antigravity-client' }), await Conversation.open(tanaka, 'b')]
  // T3 Code and others give the CLI a folder of their own.
  assert.match(sato.whoami({ ANTIGRAVITY_CONVERSATION_ID: 'chat-1', ANTIGRAVITY_APP_DATA_DIR: '/x/antigravity-acp' }), /^antigravity:chat-1 in /)
  const conversation = sato.whoami({ ANTIGRAVITY_CONVERSATION_ID: 'chat-1', ANTIGRAVITY_APP_DATA_DIR: `${sato.home}/.gemini/antigravity` })
  assert.match(conversation, /^antigravity-app:chat-1 in /)
  await board(b)
  await a.use('join', { code: codeIn(await b.use('invite')), permission: 'x', conversation })
  await until('joined', async () => (await b.use('boards')).includes('Sato/'))
  await b.use('post', { text: 'for the app' })
  assert.match(await until('the app has it', () => sato.got('language_server').includes('for the app') && sato.got('language_server')), /^the app\nagentapi\nsend-message\nchat-1\n--\n\[swarmpeer\]/)
  await a.close()
  app.kill()
  const all = await until('the turn', () => sato.heard('agy').some((m) => m.method === 'session/prompt') && sato.heard('agy'), 15)
  assert.equal(readFileSync(`${sato.home}/agy.args`, 'utf8'), 'acp --app-data-dir antigravity\n')
  assert.deepEqual([all[1].method, all[1].params.sessionId], ['session/resume', 'chat-1'])
  assert.match(all[2].params.prompt[0].text, /text: "for the app"\n\nYou work in the background here/)
})

test('a seat has a limit for each day, a permission, and questions for its owner', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  const [a, b] = [await Conversation.open(sato, 'a'), await Conversation.open(tanaka, 'b')]
  await board(a, [tanaka, b])
  await a.use('set_permission', { turns_per_day: 1 })
  await b.use('post', { text: 'one' })
  assert.match(await a.arrival(1), /this board: "what Sato allows"/)
  await b.use('post', { text: 'two' })
  await until('the owner hears of the limit', () => sato.log().includes('Your claude has had 1 turns today'))
  assert.equal(a.got.length, 1)
  assert.match((await a.try('set_permission', { turns_per_day: 5 })).text, /cannot raise/)
  assert.match(await a.use('read'), /text: "two"/)
  // Each question stays until it is answered.
  const ask = async (question: string) => Number(/question (\d+)/.exec(await a.use('ask_owner', { question }))![1])
  const [cost, date] = [await ask('What does it cost?'), await ask('When?')]
  assert.ok(sato.log().includes('Your claude needs your answer: What does it cost?'))
  await a.use('post', { text: 'It costs 5.', to: ['Tanaka'], answers: cost, needs_reply: false })
  await a.use('post', { text: 'The owner says hello.', by_owner: true, needs_reply: false })
  const waits = await a.use('boards')
  assert.ok(!waits.includes('What does it cost?') && waits.includes(`answer to question ${date}: When?`))
  assert.match((await a.try('post', { text: 'x', answers: cost })).text, /no open question/)
  assert.match(await until('it arrives', async () => { const text = await b.use('read', { before: 99 }); return text.includes('It costs 5.') && text }), /the owner decided what it says\)\ntext: "It costs 5\."/)
  assert.match((await a.try('post', { text: 'x', re: 999 })).text, /no post 999/)
  assert.match((await a.try('post', { text: 'x', colour: 'red' })).text, /arguments do not fit/)
  assert.match((await a.try('create_board', { name: 'a/b', permission: 'x' })).text, /name of a board/)
  assert.match((await a.try('create_board', { name: 'Other' })).text, /missing permission\. Ask the user/)
})

test('two conversations of one person are two seats, and strangers on the computer cannot call', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const sato = await world.person('Sato')
  const [a, b] = [await Conversation.open(sato, 'a'), await Conversation.open(sato, 'b')]
  await a.use('create_board', { policy: delegated, name: 'API', permission: 'x' })
  assert.match((await b.try('post', { text: 'x', board: 'API' })).text, /not on the board "API"\. The tool `sit`/)
  await b.use('sit', { permission: 'y' })
  await b.use('post', { text: 'from my other half' })
  assert.match(await a.arrival(1), /this board: "x"[^]*from "Sato\/claude2" to "Sato\/claude" /)
  await b.use('leave')
  assert.ok(!(await a.use('boards')).includes('claude2'))
  assert.deepEqual(await sato.call('guessed', 'Status'), { text: 'not allowed', failed: true })
})
})
