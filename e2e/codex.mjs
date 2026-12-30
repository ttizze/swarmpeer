/** Stands in for `codex app-server`. If there is a file `open`, some app has the conversation open. That one takes a text after
 * so many milliseconds as the file says, or is `busy`, and then the test can play it: the queue is a file, too. This writes
 * down what it hears, what the app has taken, and the texts that it has worked on itself until the end. */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [, , home, got] = process.argv
const say = (m) => process.stdout.write(`${JSON.stringify(m)}\n`)
const queue = () => JSON.parse(existsSync(`${home}/queue`) ? readFileSync(`${home}/queue`, 'utf8') : '[]')
const keep = (items) => writeFileSync(`${home}/queue`, JSON.stringify(items))
const app = () => existsSync(`${home}/open`) ? readFileSync(`${home}/open`, 'utf8') : ''
let threadId
let turns = 0
let turn

/** A text for a turn that is going on already belongs to that one. */
function begin(input, clientId) {
  const isNew = !turn
  if (isNew) say({ method: 'turn/started', params: { threadId, turn: { id: `turn ${++turns}`, status: 'inProgress' } } })
  turn = { id: `turn ${turns}`, text: isNew ? input[0].text : `${turn.text}\n${input[0].text}` }
  const item = { type: 'userMessage', clientId, content: input }
  for (const method of ['item/started', 'item/completed']) say({ method, params: { threadId, turnId: turn.id, item } })
  if (!isNew) return
  if (existsSync(`${home}/limit`)) setImmediate(() => end('failed', { message: 'You have hit your usage limit.' }))
  else say({ id: 0, method: 'item/commandExecution/requestApproval', params: { threadId, command: 'touch x' } })
}

function end(status, error = null) {
  const { id } = turn
  turn = undefined
  say({ method: 'turn/completed', params: { threadId, turn: { id, status, error } } })
  goOn()
}

/** Codex begins with what is in the queue as soon as nothing else goes on, and then takes it out. */
function goOn() {
  const [first, ...others] = queue()
  if (turn || !first) return
  begin(first.input, first.clientUserMessageId)
  keep(others)
}

const methods = {
  initialize: () => ({ userAgent: 'swarmpeer/0.180.0' }),
  'thread/queue/list': () => ({ data: queue() }),
  'thread/queue/add': async ({ threadId, input, clientUserMessageId }) => {
    const item = { id: `item ${Date.now()}`, input, clientUserMessageId }
    if (app() === 'busy') keep([...queue(), item])
    else {
      await new Promise((r) => setTimeout(r, Number(app())))
      appendFileSync(`${home}/app.got`, `${JSON.stringify({ threadId, text: input[0].text })}\n`)
    }
    return { queuedSubmission: item }
  },
  'thread/queue/start': () => {
    if (turn) throw new Error('thread already has an active or pending turn')
    if (!queue().length) throw new Error('queue is empty')
    goOn()
    return { turn: { id: turn.id, status: 'inProgress' } }
  },
  'thread/resume': (params) => {
    if (app()) throw new Error(`thread ${params.threadId} already has an active writer`)
    threadId = params.threadId
    setImmediate(goOn)
    return { thread: { id: threadId, turns: [] } }
  },
  'turn/start': (params) => {
    if (params.threadId !== threadId) throw new Error(`thread not found: ${params.threadId}`)
    setImmediate(() => begin(params.input))
    return { turn: { id: turn?.id ?? `turn ${turns + 1}`, status: 'inProgress' } }
  },
}

writeFileSync(`${home}/codex-home`, process.env.CODEX_HOME ?? '')
createInterface({ input: process.stdin }).on('line', async (line) => {
  appendFileSync(got, `${line}\n`)
  const { id, method, params } = JSON.parse(line)
  // The answer to the only thing that this asks.
  if (!method) {
    setTimeout(() => {
      appendFileSync(`${home}/worked.got`, `${turn.text}\n`)
      end('completed')
    }, 300)
    return
  }
  try { say({ id, result: await methods[method](params) }) } catch ({ message }) { say({ id, error: { code: -32600, message } }) }
})
