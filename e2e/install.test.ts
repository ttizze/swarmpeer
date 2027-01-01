import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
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
  sato.agent('systemd-detect-virt', 'echo "${VIRT:-none}"; [ -n "$VIRT" ]\n')
  sato.agent('loginctl', 'echo "$@" >> "$GOT"; echo "${LINGER:-yes}"\n')
  // The real one keeps servers in this file too.
  sato.agent('claude', `echo "$@" >> "$GOT"
case "$2" in
add) echo '{"mcpServers":{"swarmpeer":{"type":"stdio","command":"'"$7"'","args":["mcp"],"env":{}}}}' > "$HOME/.claude.json";;
remove) [ ! -e "$HOME/stuck" ] || { echo "no rights" >&2; exit 1; }; rm -f "$HOME/.claude.json";;
esac\n`)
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
  const page = text('release/index.html')
  assert.doesNotMatch(page, /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u)
  assert.ok(page.includes('<link rel="canonical" href="https://swarmpeer.com/">'))
  assert.ok(page.includes('<meta property="og:url" content="https://swarmpeer.com/">'))
  assert.ok(page.includes('<meta property="og:image" content="https://swarmpeer.com/swarmpeer.png">'))
  assert.ok(page.includes('<meta name="twitter:card" content="summary_large_image">'))
  assert.deepEqual(readFileSync(at('release/swarmpeer.png')), readFileSync('docs/swarmpeer.png'))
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

  // On Linux, the service may end long before the computer does.
  const hints = { 'ends when you log out[^]*`loginctl enable-linger`': { LINGER: 'no' }, 'Windows shuts WSL down[^]*instanceIdleTimeout=-1': { LINGER: 'no', VIRT: 'wsl' } }
  for (const [hint, env] of Object.entries(hints)) {
    Object.assign(sato.env, { LINGER: 'yes', VIRT: '' }, env)
    const told = sato.runProgram(program, 'install').text
    for (const other of Object.keys(hints)) assert.equal(new RegExp(other).test(told), process.platform === 'linux' && other === hint, told)
  }
  Object.assign(sato.env, { LINGER: 'yes', VIRT: '' })
  assert.ok(!/log out|WSL/.test(installed.text), installed.text)

  // An update installs again. Nothing is there twice then.
  const before = text('.codex/config.toml') + text('.claude/settings.json')
  assert.equal(install().status, 0)
  assert.equal(text('.codex/config.toml') + text('.claude/settings.json'), before)
  // Something else than the installer was made for does not take the place of the program.
  for (const path of programs) writeFileSync(path, 'something else')
  assert.deepEqual(install(), { status: 1, text: 'The download is damaged, or a new version is just being published. Try again in a few minutes.' })
  assert.equal(sato.run('status').status, 0)

  // What somebody has changed stays through an update.
  const own = { codex: text('.codex/config.toml').replace(/(tools\.post\]\napproval_mode = )"approve"/, '$1"prompt"'), claude: text('.claude/settings.json').replace(/ *"mcp__swarmpeer__post",?\n/, '') }
  assert.ok(own.codex.includes('"prompt"') && !own.claude.includes('__post'))
  writeFileSync(at('.codex/config.toml'), own.codex)
  writeFileSync(at('.claude/settings.json'), own.claude)
  assert.equal(sato.runProgram(program, 'install').status, 0)
  assert.deepEqual({ codex: text('.codex/config.toml'), claude: text('.claude/settings.json') }, own)
  // Another program, such as one that was built from the source, takes nothing of this one away.
  assert.match(sato.run('uninstall').text, /Codex: it has something else called `swarmpeer`, which stays/)
  assert.equal(text('.codex/config.toml'), own.codex)
  assert.equal(sato.runProgram(program, 'install').status, 0)

  assert.equal(sato.runProgram(program, 'uninstall').status, 0)
  assert.match(sato.run('status').text, /is not running\. Start it with: swarmpeer install/)
  assert.equal(text('.codex/config.toml'), settings['.codex/config.toml'])
  // Nothing of ours stays, also no empty place for it. Of a file that was empty or not there, only a file is left.
  for (const [path, before] of Object.entries({ ...settings, '.gemini/config/mcp_config.json': '{}', '.gemini/antigravity-cli/settings.json': '{}' })) if (path.endsWith('.json')) assert.deepEqual(JSON.parse(text(path)), JSON.parse(before), path)
  assert.ok(!existsSync(at('.gemini/config/sidecars/swarmpeer')))
  assert.ok(existsSync(`${sato.env.SWARMPEER_HOME}/boards.db`), 'what swarmpeer remembers stays')

  // What fails in the middle is made good the next time.
  rmdirSync(at('.gemini/config/sidecars'))
  writeFileSync(at('.gemini/config/sidecars'), 'in the way')
  for (const path of ['.claude/settings.json', '.gemini/antigravity-cli/settings.json']) writeFileSync(at(path), '{"permissions": {"allow": [}')
  const first = sato.run('install').text
  assert.match(first, /Claude Code has the tools\.\nWhat Claude Code may do without asking: cannot change .*settings\.json: it is not plain JSON\. It will ask before it posts/)
  assert.match(first, /Antigravity has the tools\.\nWhat Antigravity may do without asking: cannot change .*settings\.json: it is not plain JSON\. .*\nThe sidecar of the Antigravity app: cannot read .*sidecar\.json/)
  rmSync(at('.gemini/config/sidecars'))
  writeFileSync(at('.gemini/antigravity-cli/settings.json'), '{}')
  writeFileSync(at('.claude/settings.json'), '{"permissions": {"allow": ["mcp__swarmpeer__read", "Bash(ls)"]}}')
  assert.match(sato.run('install').text, /Claude Code has the tools\.\nCodex has the tools\.\nAntigravity has the tools\./)
  assert.ok(existsSync(at('.gemini/config/sidecars/swarmpeer/sidecar.json')))
  assert.deepEqual(JSON.parse(text('.gemini/antigravity-cli/settings.json')).permissions.allow.length, 4)
  assert.deepEqual(JSON.parse(text('.claude/settings.json')).permissions.allow.map((r: string) => r.replace('mcp__swarmpeer__', '')), ['read', 'Bash(ls)', 'boards', 'post', 'ask_owner'])
  // After that, what the user changes stays.
  writeFileSync(at('.claude/settings.json'), '{}')
  assert.equal(sato.run('install').status, 0)
  assert.equal(text('.claude/settings.json'), '{}')
  // Something else that has the same name is not ours.
  assert.equal(sato.run('uninstall').status, 0)
  mkdirSync(at('.gemini/config/sidecars/swarmpeer'), { recursive: true })
  writeFileSync(at('.gemini/config/sidecars/swarmpeer/sidecar.json'), '{"command":"my-own"}')
  for (const command of ['install', 'install', 'uninstall']) {
    assert.match(sato.run(command).text, /The sidecar of the Antigravity app: it has something else called `swarmpeer`, which stays/)
    // The user takes the rules away. That is no reason to begin again.
    if (command === 'install') writeFileSync(at('.gemini/antigravity-cli/settings.json'), '{}')
    else assert.equal(text('.gemini/antigravity-cli/settings.json'), '{}')
    assert.equal(text('.gemini/config/sidecars/swarmpeer/sidecar.json'), '{"command":"my-own"}')
    assert.equal(JSON.parse(text('.gemini/config/config.json')).sidecars?.swarmpeer, undefined)
  }
  assert.ok(!text('.gemini/config/mcp_config.json').includes('swarmpeer'), 'the other parts are independent')
  // An app that does not get the tools gets no rules for them either.
  chmodSync(at('.gemini/config/mcp_config.json'), 0o444)
  assert.match(sato.run('install').text, /Antigravity: \S+\/mcp_config\.json is read-only/)
  assert.equal(text('.gemini/antigravity-cli/settings.json'), '{}')
  chmodSync(at('.gemini/config/mcp_config.json'), 0o644)
  assert.equal(sato.run('uninstall').status, 0)

  assert.equal(sato.run('install').status, 0)
  writeFileSync(at('stuck'), '')
  assert.match(sato.run('uninstall').text, /Claude Code: `claude mcp remove --scope user swarmpeer` failed: no rights/)
  rmSync(at('stuck'))
  assert.match(sato.run('uninstall').text, /Claude Code does not have the tools any more\./)

  // Settings that somebody else looks after are left alone.
  const mine = '{"mcpServers":{"swarmpeer":{"command":"my-own"}}}'
  writeFileSync(at('.gemini/config/mcp_config.json'), mine)
  writeFileSync(at('.codex/config.toml'), settings['.codex/config.toml']!)
  writeFileSync(at('.claude/settings.json'), '// not plain JSON\n{}')
  chmodSync(at('.codex/config.toml'), 0o444)
  const { status, text: told } = sato.run('install')
  assert.equal(status, 0)
  assert.match(told, /Codex: \S+\/config\.toml is read-only/)
  assert.equal(text('.codex/config.toml'), settings['.codex/config.toml'])
  assert.match(told, /What Claude Code may do without asking: cannot change .*settings\.json: it is not plain JSON\. It will ask before it posts, until you add these to `permissions\.allow` there: \["mcp__swarmpeer__boards"/)
  assert.equal(text('.claude/settings.json'), '// not plain JSON\n{}')
  assert.match(told, /Antigravity: it has something else called `swarmpeer`, which stays/)
  assert.equal(text('.gemini/config/mcp_config.json'), mine)
})
