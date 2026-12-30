import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Conversation, World, join, until } from './people.ts'

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('nothing that was accepted is lost, whatever is killed and whenever', async (t) => {
  const world = await World.begin()
  t.after(() => world.end())
  const [sato, tanaka] = [await world.person('Sato'), await world.person('Tanaka')]
  // Handing over takes a moment, so that it can be interrupted.
  sato.agent('codex', 'sleep 0.1; for last; do :; done; printf "%s\\n=====\\n" "$last" >> "$GOT"\n')
  const [a, b] = [await Conversation.open(sato, 'a', { app: 'codex-mcp-client' }), await Conversation.open(tanaka, 'b')]
  await a.use('create_board', { name: 'API', permission: 'x', conversation: sato.whoami({ CODEX_THREAD_ID: 'thread-1' }) })
  await a.use('set_permission', { board: 'API', seat: 'codex', turns_per_day: 10_000 })
  await join(a, tanaka, b)

  const end = Date.now() + 12_000
  const accepted: string[] = []
  const writing = (async () => {
    for (let i = 1; Date.now() < end; i++) {
      const { failed } = await b.try('post', { text: `job ${i}.` })
      if (!failed) accepted.push(`job ${i}.`)
      await pause(Math.random() * 100)
    }
  })()
  let killed = 0
  const killing = (async () => {
    while (Date.now() < end) {
      await pause(Math.random() * 500)
      const who = Math.random()
      if (who < 0.4) { await sato.off(); await sato.on() }
      else if (who < 0.8) { await tanaka.off(); await tanaka.on() }
      else { await world.stopServer(); await world.serve() }
      killed++
    }
  })()
  await Promise.all([writing, killing])
  // Both connect at once after a start.
  for (const p of [sato, tanaka]) { await p.off(); await p.on() }

  const got = () => sato.got('codex').split('=====\n').filter(Boolean)
  await until('all of it', () => accepted.every((job) => got().some((text) => text.includes(`"${job}"`))), 20)
  // Some may come twice. A command that was running at the end of a service may even come through after the next
  // attempt. So each time, the agent hears what to do then.
  for (const text of got()) assert.ok(text.includes('If you have had one of these posts before'))
  const jobs = got().flatMap((text) => [...text.matchAll(/text: "(job \d+\.)"/g)].map(([, job]) => job!))
  assert.ok(accepted.length > 10 && killed > 5, `${accepted.length} posts, ${killed} kills`)
  t.diagnostic(`${accepted.length} posts, ${killed} kills, ${got().length} turns, ${jobs.length - new Set(jobs).size} came twice`)
})
