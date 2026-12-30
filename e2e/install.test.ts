import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { Person, World } from './people.ts'

test('install starts the service and gives its tools to the agents, and uninstall takes all of it back', async (t) => {
  const world = new World()
  const sato = new Person(world, 'Sato')
  const at = (path: string) => `${sato.home}/${path}`
  const text = (path: string) => readFileSync(at(path), 'utf8')
  t.after(() => {
    // The world does not know this service.
    if (existsSync(at('pid'))) process.kill(Number(text('pid')))
    return world.end()
  })
  // Stand-ins, so that the services of whoever runs this stay as they are.
  const service = `echo "$@" >> "$GOT"
case "$*" in *bootout*|*disable*|*restart*) kill $(cat "$HOME/pid"); rm "$HOME/pid"; sleep 0.1;; esac 2>/dev/null
case "$*" in *bootstrap*|*restart*) ${sato.program} run 2>/dev/null & echo $! > "$HOME/pid";; esac\n`
  for (const name of ['launchctl', 'systemctl']) sato.agent(name, service)
  sato.agent('claude', 'echo "$@" >> "$GOT"\n')
  const settings: Record<string, string> = {
    '.claude/settings.json': '{"permissions":{"defaultMode":"default","allow":["Bash(ls)"]},"rate":1.50}',
    '.codex/config.toml': 'model = "x"\n\n[projects."/a"]\ntrust_level = "trusted"\n',
    '.gemini/config/mcp_config.json': '',
    '.gemini/config/config.json': '{"plugins":{"p":{"enabled":true}}}',
  }
  for (const folder of ['.claude', '.codex', '.gemini/config', '.gemini/antigravity', '.gemini/antigravity-cli']) mkdirSync(at(folder), { recursive: true })
  for (const [path, before] of Object.entries(settings)) writeFileSync(at(path), before)

  const installed = sato.run('install')
  assert.equal(installed.status, 0, installed.text)
  for (const line of ['The service runs, and starts with your login.', 'Claude Code has the tools.', 'Codex has the tools.', 'Antigravity has the tools.']) assert.ok(installed.text.includes(line), installed.text)
  assert.equal(sato.run('status').text, 'There are no boards yet.')
  assert.ok(sato.got('claude').endsWith(`mcp add --scope user swarmpeer -- ${sato.program} mcp\n`))
  const allowed = JSON.parse(text('.claude/settings.json'))
  assert.deepEqual(allowed.permissions.allow.slice(0, 2), ['Bash(ls)', 'mcp__swarmpeer__boards'])
  assert.ok(text('.claude/settings.json').includes('"rate": 1.50'))
  assert.ok(text('.codex/config.toml').startsWith(`${settings['.codex/config.toml']}\n[mcp_servers.swarmpeer]\ncommand = "${sato.program}"`))
  assert.deepEqual(JSON.parse(text('.gemini/config/mcp_config.json')), { mcpServers: { swarmpeer: { command: sato.program, args: ['mcp'] } } })
  assert.deepEqual(JSON.parse(text('.gemini/config/config.json')).sidecars, { swarmpeer: { enabled: true } })
  assert.deepEqual(JSON.parse(text('.gemini/config/sidecars/swarmpeer/sidecar.json')).args, ['sidecar'])

  // An update installs again. Nothing is there twice then.
  const before = text('.codex/config.toml') + text('.claude/settings.json')
  assert.equal(sato.run('install').status, 0)
  assert.equal(text('.codex/config.toml') + text('.claude/settings.json'), before)

  assert.equal(sato.run('uninstall').status, 0)
  assert.match(sato.run('status').text, /does not answer\. Start it with: swarmpeer install/)
  assert.equal(text('.codex/config.toml'), settings['.codex/config.toml'])
  assert.deepEqual(JSON.parse(text('.claude/settings.json')), JSON.parse(settings['.claude/settings.json']!))
  assert.ok(!existsSync(at('.gemini/config/sidecars/swarmpeer')))
  assert.ok(existsSync(`${sato.env.SWARMPEER_HOME}/boards.db`), 'what swarmpeer remembers stays')

  // Settings that somebody else looks after are left alone.
  writeFileSync(at('.claude/settings.json'), '// not plain JSON\n{}')
  const { status, text: told } = sato.run('install')
  assert.equal(status, 0)
  assert.match(told, /Claude Code: cannot change .*settings\.json: it is not plain JSON\. It will ask before it posts, until you add these to `permissions\.allow` there: \["mcp__swarmpeer__boards"/)
  assert.equal(text('.claude/settings.json'), '// not plain JSON\n{}')
})
