import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { makeInstallers } from '../install/make.ts'
import { Person, World } from './people.ts'

test('one command installs the service and gives its tools to the agents, and uninstall takes all of it back', async (t) => {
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
case "$*" in *bootstrap*|*restart*) "$HOME/.local/bin/swarmpeer" run 2>/dev/null & echo $! > "$HOME/pid";; esac\n`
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

  // A release, in which every system has the program of this one.
  const programs = ['macos-arm64', 'linux-arm64', 'linux-x64', 'windows-x64.exe'].map((system) => at(`release/swarmpeer-${system}`))
  mkdirSync(at('release'))
  for (const path of programs) copyFileSync(sato.program, path)
  makeInstallers(at('release'), `file://${at('release')}`)
  const install = () => {
    const { status, stdout, stderr } = spawnSync('sh', [at('release/install.sh')], { env: sato.env, encoding: 'utf8', timeout: 30_000 })
    assert.deepEqual(readdirSync(at('.local/bin')), ['swarmpeer'], 'nothing else stays there')
    return { status, text: (stdout + stderr).trim() }
  }

  const installed = install()
  assert.equal(installed.status, 0, installed.text)
  const program = realpathSync(at('.local/bin/swarmpeer'))
  for (const line of ['The service runs, and starts with your login.', 'Claude Code has the tools.', 'Codex has the tools.', 'Antigravity has the tools.']) assert.ok(installed.text.includes(line), installed.text)
  assert.equal(sato.run('status').text, 'There are no boards yet.')
  assert.ok(sato.got('claude').endsWith(`mcp add --scope user swarmpeer -- ${program} mcp\n`))
  const allowed = JSON.parse(text('.claude/settings.json'))
  assert.deepEqual(allowed.permissions.allow.slice(0, 2), ['Bash(ls)', 'mcp__swarmpeer__boards'])
  assert.ok(text('.claude/settings.json').includes('"rate": 1.50'))
  assert.ok(text('.codex/config.toml').startsWith(`${settings['.codex/config.toml']}\n[mcp_servers.swarmpeer]\ncommand = "${program}"`))
  assert.deepEqual(JSON.parse(text('.gemini/config/mcp_config.json')), { mcpServers: { swarmpeer: { command: program, args: ['mcp'] } } })
  assert.deepEqual(JSON.parse(text('.gemini/config/config.json')).sidecars, { swarmpeer: { enabled: true } })
  assert.deepEqual(JSON.parse(text('.gemini/config/sidecars/swarmpeer/sidecar.json')).args, ['sidecar'])

  // An update installs again. Nothing is there twice then.
  const before = text('.codex/config.toml') + text('.claude/settings.json')
  assert.equal(install().status, 0)
  assert.equal(text('.codex/config.toml') + text('.claude/settings.json'), before)
  // Something else than the installer was made for does not take the place of the program.
  for (const path of programs) writeFileSync(path, 'something else')
  assert.deepEqual(install(), { status: 1, text: 'The download is damaged. Try again.' })
  assert.equal(sato.run('status').status, 0)

  assert.equal(sato.run('uninstall').status, 0)
  assert.match(sato.run('status').text, /is not running\. Start it with: swarmpeer install/)
  assert.equal(text('.codex/config.toml'), settings['.codex/config.toml'])
  assert.deepEqual(JSON.parse(text('.claude/settings.json')), JSON.parse(settings['.claude/settings.json']!))
  assert.ok(!existsSync(at('.gemini/config/sidecars/swarmpeer')))
  assert.ok(existsSync(`${sato.env.SWARMPEER_HOME}/boards.db`), 'what swarmpeer remembers stays')

  // Settings that somebody else looks after are left alone.
  writeFileSync(at('.claude/settings.json'), '// not plain JSON\n{}')
  chmodSync(at('.codex/config.toml'), 0o444)
  const { status, text: told } = sato.run('install')
  assert.equal(status, 0)
  assert.match(told, /Codex: \S+\/config\.toml is read-only/)
  assert.equal(text('.codex/config.toml'), settings['.codex/config.toml'])
  assert.match(told, /Claude Code: cannot change .*settings\.json: it is not plain JSON\. It will ask before it posts, until you add these to `permissions\.allow` there: \["mcp__swarmpeer__boards"/)
  assert.equal(text('.claude/settings.json'), '// not plain JSON\n{}')
})
