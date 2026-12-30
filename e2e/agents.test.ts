import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { Conversation, type Person, World, board, join, until } from './people.ts'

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
/** Claude Code starts its tools with the conversation, also those of swarmpeer, and then the conversation is open there. */
const startsItsTools = (program: string) => `seat=\${line#*'"SWARMPEER_SEAT","value":"'}; seat=\${seat%%'"'*}
      { echo '{"jsonrpc":"2.0","id":0,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/clientInfo":{"name":"claude-code"}}}}'; sleep 30; } |
        SWARMPEER_SEAT="$seat" CLAUDE_CODE_SESSION_ID=a CLAUDE_CODE_MESSAGING_SOCKET="$HOME/a.sock" CLAUDE_CODE_MESSAGING_TOKEN=x "${program}" mcp >/dev/null &
      sleep 0.5`
/** Codex has a protocol of its own. This one goes on with a conversation that nobody has open, unless there is a file `limit`. */
const speaksCodex = `
echo "$CODEX_HOME" > "$HOME/codex-home"
while read -r line; do
  printf '%s\\n' "$line" >> "$GOT"
  id=\${line#*'"id":'}; id=\${id%%,*}
  case "$line" in
    *'"method":"initialize"'*) echo '{"id":'"$id"',"result":{"userAgent":"swarmpeer/0.180.0"}}';;
    *'"method":"thread/resume"'*) echo '{"id":'"$id"',"result":{"thread":{"id":"thread-1","turns":[]}}}';;
    *'"method":"turn/start"'*) echo '{"id":'"$id"',"result":{"turn":{"id":"turn '"$id"'","status":"inProgress"}}}'; turn=$id
      if [ -e "$HOME/limit" ]; then echo '{"method":"turn/completed","params":{"turn":{"id":"turn '"$id"'","status":"failed","error":{"message":"You have hit your usage limit."}}}}'
      else echo '{"id":77,"method":"item/commandExecution/requestApproval","params":{"command":"touch x"}}'; fi;;
    *'"id":77'*) echo '{"method":"turn/completed","params":{"turn":{"id":"turn '"$turn"'","status":"completed","error":null}}}';;
  esac
done
`
const heard = (p: Person, agent: string) => p.got(agent).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))

async function withCopilot(able: string, more = '') {
  const world = await World.begin()
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.agent('copilot', speaksAcp(able, more))
  const [a, b] = [await Conversation.open(sato, 'a', { app: 'copilot-cli' }), await Conversation.open(tanaka, 'b')]
  await a.use('create_board', { name: 'API', permission: 'x', conversation: sato.whoami({ COPILOT_AGENT_SESSION_ID: 'saved' }) })
  await join(a, tanaka, b)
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
  const all = await until('the turn', () => heard(sato, 'copilot').some((m) => m.id === 77) && heard(sato, 'copilot'), 12)
  assert.deepEqual(all.map((m) => m.method ?? m.id), ['initialize', 'session/resume', 'session/prompt', 77])
  assert.equal(all[1].params.sessionId, 'saved')
  assert.equal(all[1].params.cwd.replace('/private', ''), sato.home)
  const [tools] = all[1].params.mcpServers
  assert.deepEqual([tools.name, tools.args, tools.env[0].name], ['swarmpeer', ['mcp'], 'SWARMPEER_SEAT'])
  assert.ok(all[2].params.prompt[0].text.includes('work for you'))
  assert.deepEqual(all[3].result, { outcome: { outcome: 'selected', optionId: 'once' } })
  // The agent answers with these tools, as the seat that it was started for.
  const working = await Conversation.open(sato, 'w', { app: 'copilot-cli', env: { SWARMPEER_SEAT: tools.env[0].value } })
  await working.use('post', { text: 'done', re: Number(/re (\d+)/.exec(all[2].params.prompt[0].text)![1]) })
  assert.match(await b.arrival(1), /from "Sato\/copilot"[^]*text: "done"/)
  rmSync(`${sato.home}/works`)
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(heard(sato, 'copilot').length, all.length, 'it has answered, so nobody asks for that')
})

for (const [what, more] of [['ends', ''], ['dies', '[ -e "$HOME/asked" ] && exit 1; touch "$HOME/asked";']]) test(`an agent in the background that ends without an answer hears of that once, and if it ${what} then, its owner does`, async (t) => {
  const { world, sato, a, b } = await withCopilot('{"loadSession":true}', more)
  t.after(() => world.end())
  await a.close()
  await b.use('post', { text: 'what?' })
  await until('the owner hears of it', () => sato.log().includes('Your copilot has not answered post 3, and somebody waits for that.'), 12)
  const [first, second, ...others] = heard(sato, 'copilot').filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text)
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
  const all = await until('the turn', () => heard(sato, 'copilot').some((m) => m.id === 77) && heard(sato, 'copilot'), 12)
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
  const all = await until('the next one', () => heard(sato, 'copilot').filter((m) => m.method === 'session/prompt').length === 2 && heard(sato, 'copilot'), 12)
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
    const all = heard(sato, 'copilot').filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text)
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
  const [a, b] = [await Conversation.open(sato, 'a', { app: 'codex-mcp-client' }), await Conversation.open(tanaka, 'b')]
  await a.use('create_board', { name: 'API', permission: 'x', conversation: sato.whoami({ CODEX_THREAD_ID: 'thread-1' }) })
  await join(a, tanaka, b)
  await b.use('post', { text: 'one' })
  await until('the owner hears why', () => sato.log().includes('did not reach your codex: its app could not go on with the conversation in the background (login expired)'))
  await b.use('post', { text: 'two' })
  sato.codex()
  const [got] = await until('both', () => sato.codexGot().length > 0 && sato.codexGot())
  assert.match(got!.text, /text: "one"[^]*text: "two"/)
  assert.equal(sato.log().split('did not reach your codex').length, 2, 'the owner hears of it once')
})

test('Claude Code goes on with its closed conversation, although it is open there then', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.agent('npx', speaksAcp('{"loadSession":true}', '', startsItsTools(sato.program)))
  const [a, b] = [await Conversation.open(sato, 'a'), await Conversation.open(tanaka, 'b')]
  await board(a, [tanaka, b])
  await a.close()
  await b.use('post', { text: 'work for you' })
  const all = await until('the turn', () => heard(sato, 'npx').some((m) => m.id === 77) && heard(sato, 'npx'), 12)
  assert.deepEqual(all.slice(0, 4).map((m) => m.method ?? m.id), ['initialize', 'session/load', 'session/prompt', 77])
  assert.match(all[2].params.prompt[0].text, /text: "work for you"\n\nYou work in the background here/)
})

test('Codex goes on with a conversation that nobody has open, and tries again if it could not', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.agent('codex', speaksCodex)
  const [a, b] = [await Conversation.open(sato, 'a', { app: 'codex-mcp-client' }), await Conversation.open(tanaka, 'b')]
  // Somebody has another Codex for work.
  mkdirSync(`${sato.home}/work codex`)
  await a.use('create_board', { name: 'API', permission: 'x', conversation: sato.whoami({ CODEX_THREAD_ID: 'thread-1', CODEX_HOME: `${sato.home}/work codex` }) })
  await join(a, tanaka, b)
  writeFileSync(`${sato.home}/limit`, '')
  await b.use('post', { text: 'work for you' })
  await until('the owner hears why', () => sato.log().includes('did not reach your codex: its app could not go on with the conversation in the background (You have hit your usage limit.)'))
  rmSync(`${sato.home}/limit`)
  const all = await until('it has worked, and has heard that it did not answer', () => heard(sato, 'codex').filter((m) => m.id === 77).length === 2 && heard(sato, 'codex'), 15)
  assert.deepEqual(all.map((m) => m.method ?? m.id), ['initialize', 'thread/resume', 'turn/start', 'initialize', 'thread/resume', 'turn/start', 77, 'turn/start', 77])
  assert.deepEqual([all[4].params.threadId, all[4].params.config['mcp_servers.swarmpeer'].args, all[6].result], ['thread-1', ['mcp'], { decision: 'accept' }])
  assert.match(all[5].params.input[0].text, /text: "work for you"\n\nYou work in the background here/)
  assert.match(all[7].params.input[0].text, /You have not answered post 3/)
  assert.equal(readFileSync(`${sato.home}/codex-home`, 'utf8').trim(), `${sato.home}/work codex`)
  // It answers with the tools that it was given, as the seat that it works for.
  const working = await Conversation.open(sato, 'w', { app: 'codex-mcp-client', env: { SWARMPEER_SEAT: all[4].params.config['mcp_servers.swarmpeer'].env.SWARMPEER_SEAT } })
  await working.use('post', { text: 'done', re: 3 })
  assert.match(await b.arrival(1), /from "Sato\/codex"[^]*text: "done"/)
})

test('what an app has not taken out of the queue of Codex goes on once that app is closed', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  // The app is busy, and then it is closed. Codex goes on with its queue as soon as somebody opens the conversation.
  sato.agent('codex', `while read -r line; do
  printf '%s\\n' "$line" >> "$GOT"
  id=\${line#*'"id":'}; id=\${id%%,*}
  case "$line" in
    *'"method":"initialize"'*) echo '{"id":'"$id"',"result":{}}';;
    *'"method":"thread/resume"'*) if [ -e "$HOME/closed" ]; then echo '{"id":'"$id"',"result":{"thread":{"id":"thread-1"}}}'; echo '{"method":"turn/started","params":{"turn":{"id":"t"}}}'
      sleep 0.3; echo '{"method":"turn/completed","params":{"turn":{"id":"t","status":"completed"}}}'
      else echo '{"id":'"$id"',"error":{"code":-32600,"message":"thread thread-1 already has an active writer"}}'; fi;;
    *'"method":"thread/queue/add"'*) echo '{"id":'"$id"',"result":{"queuedSubmission":{"id":"q"}}}';;
    *'"method":"thread/queue/list"'*) echo '{"id":'"$id"',"result":{"data":[{"id":"q"}]}}'; touch "$HOME/closed";;
    *'"method":"turn/start"'*) echo '{"id":'"$id"',"result":{"turn":{"id":"t2"}}}';;
  esac
done\n`)
  const [a, b] = [await Conversation.open(sato, 'a', { app: 'codex-mcp-client' }), await Conversation.open(tanaka, 'b')]
  await a.use('create_board', { name: 'API', permission: 'x', conversation: sato.whoami({ CODEX_THREAD_ID: 'thread-1' }) })
  await join(a, tanaka, b)
  await b.use('post', { text: 'work for you' })
  const all = await until('it has worked, and hears that it did not answer', () => heard(sato, 'codex').some((m) => m.method === 'turn/start') && heard(sato, 'codex'), 12)
  assert.deepEqual(all.map((m) => m.method), ['initialize', 'thread/resume', 'thread/queue/add', 'thread/queue/list', 'thread/resume', 'turn/start'])
  assert.match(all[5].params.input[0].text, /You have not answered post 3/)
})

test('a conversation of the Antigravity app gets posts through the program that runs beside the app', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  sato.agent('agentapi', 'printf "%s\\n" "$ANTIGRAVITY_LS_ADDRESS" "$@" >> "$GOT"\n')
  const [a, b] = [await Conversation.open(sato, 'a', { app: 'antigravity-client' }), await Conversation.open(tanaka, 'b')]
  const conversation = sato.whoami({ ANTIGRAVITY_CONVERSATION_ID: 'chat-1' })
  assert.match(conversation, /^antigravity-app:chat-1 in /)
  await a.use('create_board', { name: 'API', permission: 'x', conversation })
  await join(a, tanaka, b)
  await b.use('post', { text: 'for the app' })
  await until('the owner hears what helps', () => sato.log().includes('Posts wait for your antigravity-app. Open the Antigravity app'))
  sato.start(['sidecar'], { ANTIGRAVITY_LS_ADDRESS: 'the app' })
  assert.match(await until('the app has it', () => sato.got('agentapi').includes('for the app') && sato.got('agentapi')), /^the app\nsend-message\nchat-1\n--\n\[swarmpeer\]/)
})

test('a seat has a limit for each day, a permission, and questions for its owner', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  const [a, b] = [await Conversation.open(sato, 'a'), await Conversation.open(tanaka, 'b')]
  await board(a, [tanaka, b])
  await a.use('set_permission', { turns_per_day: 1, permission: 'only the weather' })
  await b.use('post', { text: 'one' })
  assert.match(await a.arrival(1), /this board: "only the weather"/)
  await b.use('post', { text: 'two' })
  await until('the owner hears of the limit', () => sato.log().includes('Your claude has had 1 turns today'))
  assert.equal(a.got.length, 1)
  await a.use('set_permission', { turns_per_day: 5 })
  assert.match(await a.arrival(2), /text: "two"/)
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
  await a.use('create_board', { name: 'API', permission: 'x' })
  assert.match((await b.try('post', { text: 'x', board: 'API' })).text, /not on the board "API"\. The tool `sit`/)
  await b.use('sit', { permission: 'y' })
  await b.use('post', { text: 'from my other half' })
  assert.match(await a.arrival(1), /this board: "x"[^]*from "Sato\/claude2" to "Sato\/claude" /)
  await b.use('leave')
  assert.ok(!(await a.use('boards')).includes('claude2'))
  assert.deepEqual(await sato.call('guessed', 'Status'), { text: 'not allowed', failed: true })
})
})
