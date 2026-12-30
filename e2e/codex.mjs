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
const threadId = 'thread-1'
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
  else say({ id: 77, method: 'item/commandExecution/requestApproval', params: { threadId, command: 'touch x' } })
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

writeFileSync(`${home}/codex-home`, process.env.CODEX_HOME ?? '')
createInterface({ input: process.stdin }).on('line', (line) => {
  appendFileSync(got, `${line}\n`)
  const { id, method, params } = JSON.parse(line)
  if (id === 77) {
    setTimeout(() => {
      appendFileSync(`${home}/worked.got`, `${turn.text}\n`)
      end('completed')
    }, 300)
    return
  }
  const answer = (result) => say({ id, result })
  if (method === 'initialize') answer({ userAgent: 'swarmpeer/0.180.0' })
  if (method === 'thread/queue/list') answer({ data: queue() })
  if (method === 'thread/queue/delete') {
    const others = queue().filter((item) => item.id !== params.queuedSubmissionId)
    answer({ deleted: others.length < queue().length })
    keep(others)
  }
  if (method === 'thread/queue/add') {
    const item = { id: `item ${Date.now()}`, input: params.input, clientUserMessageId: params.clientUserMessageId }
    if (app() === 'busy') {
      keep([...queue(), item])
      answer({ queuedSubmission: item })
    } else setTimeout(() => {
      appendFileSync(`${home}/app.got`, `${JSON.stringify({ threadId, text: item.input[0].text })}\n`)
      answer({ queuedSubmission: item })
    }, Number(app()))
  }
  if (method === 'thread/resume') {
    if (app()) say({ id, error: { code: -32600, message: `thread ${threadId} already has an active writer` } })
    else {
      answer({ thread: { id: threadId, turns: [] } })
      goOn()
    }
  }
  if (method === 'turn/start') {
    answer({ turn: { id: turn?.id ?? `turn ${turns + 1}`, status: 'inProgress' } })
    begin(params.input)
  }
})
