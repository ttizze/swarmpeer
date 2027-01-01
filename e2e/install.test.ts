import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { makeInstallers } from '../install/make.ts'
import { Person, World } from './people.ts'

test('install, update and uninstall manage only the service', async (t) => {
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
  const page = text('release/index.html')
  assert.doesNotMatch(page, /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u)
  assert.ok(page.includes('<link rel="canonical" href="https://swarmpeer.com/">'))
  assert.ok(page.includes('<meta property="og:url" content="https://swarmpeer.com/">'))
  const card = 'https://swarmpeer.com/swarmpeer-og-en.png'
  assert.ok(page.includes(`<meta property="og:image" content="${card}">`))
  assert.ok(page.includes(`<meta name="twitter:image" content="${card}">`))
  assert.ok(page.includes('<meta name="twitter:card" content="summary_large_image">'))
  const image = readFileSync('docs/swarmpeer.png')
  for (const name of ['swarmpeer-og-en.png', 'swarmpeer.png']) assert.deepEqual(readFileSync(at(`release/${name}`)), image)
  const install = () => {
    const { status, stdout, stderr } = spawnSync('sh', [at('release/install.sh')], { env: sato.env, encoding: 'utf8', timeout: 30_000 })
    assert.deepEqual(readdirSync(at('.local/bin')), ['swarmpeer'], 'nothing else stays there')
    return { status, text: (stdout + stderr).trim() }
  }

  const installed = install()
  assert.equal(installed.status, 0, installed.text)
  const program = realpathSync(at('.local/bin/swarmpeer'))
  assert.ok(installed.text.includes('The service runs, and starts with your login.'), installed.text)
  assert.ok(installed.text.includes(program + ' mcp'))
  assert.equal(sato.run('status').text, 'There are no boards yet.')
  const unchanged = () => {
    for (const [path, before] of Object.entries(settings)) assert.equal(text(path), before)
    assert.equal(sato.got('claude'), '')
    for (const file of ['.claude.json', '.gemini/config/sidecars', 'data/without_rules.json']) assert.ok(!existsSync(at(file)))
  }
  unchanged()
  for (const path of Object.keys(settings)) chmodSync(at(path), 0o400)

  // On Linux, the service may end long before the computer does.
  const hints = { 'ends when you log out[^]*`loginctl enable-linger`': { LINGER: 'no' }, 'Windows shuts WSL down[^]*instanceIdleTimeout=-1': { LINGER: 'no', VIRT: 'wsl' } }
  for (const [hint, env] of Object.entries(hints)) {
    Object.assign(sato.env, { LINGER: 'yes', VIRT: '' }, env)
    const told = sato.runProgram(program, 'install').text
    for (const other of Object.keys(hints)) assert.equal(new RegExp(other).test(told), process.platform === 'linux' && other === hint, told)
  }
  Object.assign(sato.env, { LINGER: 'yes', VIRT: '' })
  assert.ok(!/log out|WSL/.test(installed.text), installed.text)

  assert.equal(install().status, 0)
  unchanged()
  // Something else than the installer was made for does not take the place of the program.
  for (const path of programs) writeFileSync(path, 'something else')
  assert.deepEqual(install(), { status: 1, text: 'The download is damaged, or a new version is just being published. Try again in a few minutes.' })
  assert.equal(sato.run('status').status, 0)

  unchanged()
  assert.equal(sato.runProgram(program, 'uninstall').status, 0)
  unchanged()
  assert.ok(existsSync(at('data/boards.db')))
})
