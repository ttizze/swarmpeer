"""The Windows program in Wine: two people, a board, and an installation. `just check-windows` runs it in Docker.

There is no working PowerShell in Wine, so notifications and the usual way to start the service are not covered.
On a Mac, Wine itself ends now and then with "rosetta error: invalid gdt selector index". That is no failure of swarmpeer,
so an installation that has met it is repeated.
"""
import json, os, re, subprocess, sys, threading, time
EXE = '/tmp/people/swarmpeer.exe'
CODEX = 'node_modules/@openai/codex/bin/codex.js'
win = lambda p: 'Z:' + p.replace('/', '\\')
# Wine's own PowerShell does nothing, and reports that all of it went well. So there should be none.
BASE = {'HOME': '/root', 'WINEPREFIX': '/tmp/w', 'WINEDEBUG': '-all', 'WINEDLLOVERRIDES': 'powershell.exe=n', 'PATH': os.environ['PATH']}
def fail(why):
    for n in ('Sato', 'Tanaka'): print('---', n, read(f'/tmp/people/{n}/data/log')[-900:], read(f'/tmp/people/{n}/errors')[-600:])
    print(subprocess.run('ps aux | grep "[s]warmpeer.exe" | cut -c1-150', shell=True, capture_output=True).stdout.decode()); sys.exit(f'FAILED: {why}')
def until(what, look, seconds=40):
    end = time.time() + seconds
    while time.time() < end:
        found = look()
        if found: return found
        time.sleep(0.2)
    fail(f'{what} did not happen')
def read(path): return open(path, encoding='utf8', errors='replace').read() if os.path.exists(path) else ''
class Person:
    def __init__(s, name):
        s.name, s.home = name, f'/tmp/people/{name}'
        os.makedirs(s.home + '/data'); os.makedirs(s.home + '/bin')
        s.env = {**BASE, 'SWARMPEER_HOME': win(s.home + '/data'), 'WINEPATH': win(s.home + '/bin'), 'GOT': win(s.home + '/got')}
        json.dump({'name': name, 'server': 'ws://127.0.0.1:8787', 'token': '', 'notifications': False}, open(s.home + '/data/settings.json', 'w'))
        # npm installs a script that starts Node.js with another script.
        os.makedirs(s.home + '/bin/node_modules/@openai/codex/bin'); open(s.home + '/bin/' + CODEX, 'w').close()
        open(s.home + '/bin/codex', 'w').write('#!/bin/sh\n')
        open(s.home + '/bin/codex.cmd', 'w').write('@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\nSET "_prog=node"\r\nendLocal & "%_prog%"  "%dp0%\\' + CODEX.replace('/', '\\') + '" %*\r\n')
        subprocess.run(['cp', '/from/target/standin.exe', s.home + '/bin/node.exe'], check=True)
        s.service = s.start('run')
        until(name + "'s service", lambda: s.run('status')[0] == 0)
    def start(s, what, **env): return subprocess.Popen(['wine', EXE, what], env={**s.env, **env}, stdout=subprocess.DEVNULL, stderr=open(s.home + '/errors', 'ab'), cwd=s.home)
    def run(s, *args, **env):
        # Wine itself hands its error output to everything that it starts, so a pipe there would never end.
        r = subprocess.run(['wine', EXE, *args], env={**s.env, **env}, stdout=subprocess.PIPE, stderr=open('/tmp/people/err', 'wb'), cwd=s.home, timeout=60)
        return r.returncode, (r.stdout.decode('utf8', 'replace') + read('/tmp/people/err')).strip()
class Conversation:
    def __init__(s, person, app):
        s.n, s.answers, s.app = 0, {}, app
        s.p = subprocess.Popen(['wine', EXE, 'mcp'], env=person.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=person.home)
        threading.Thread(target=s.listen, daemon=True).start()
        s.call('initialize', {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': app, 'version': '1'}})
        s.write({'jsonrpc': '2.0', 'method': 'notifications/initialized'})
    def listen(s):
        for line in s.p.stdout: m = json.loads(line); s.answers[m.get('id')] = m
    def write(s, m): s.p.stdin.write((json.dumps(m) + '\n').encode()); s.p.stdin.flush()
    def call(s, method, params):
        s.n += 1; n = s.n; s.write({'jsonrpc': '2.0', 'id': n, 'method': method, 'params': params})
        return until(method, lambda: s.answers.get(n))
    def use(s, tool, **args):
        meta = {'x-codex-turn-metadata': {'thread_id':'thread-1'}} if s.app == 'codex-mcp-client' else {}
        r = s.call('tools/call', {'name': tool, 'arguments': args, '_meta':meta})['result']
        text = r['content'][0]['text']
        if r.get('isError'): fail(f'{tool}: {text}')
        return text
subprocess.run(['wineserver', '-p'], env=BASE); keep = subprocess.Popen(['wine', 'cmd', '/c', 'ping -n 999 127.0.0.1 >nul'], env=BASE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); time.sleep(4)
os.makedirs('/tmp/people'); subprocess.run(['cp', '/from/target/public/swarmpeer-windows-x64.exe', EXE], check=True)
subprocess.run(['wine', 'reg', 'add', r'HKCU\Software\Wine', '/v', 'Version', '/d', 'win10', '/f'], env=BASE, capture_output=True)
profile = '/tmp/w/drive_c/users/root'
os.makedirs(profile + '/.t3/bin', exist_ok=True)
open(profile + '/.t3/bin/t3.cmd', 'w').write('@"Z:\\from\\target\\standin.exe" %*\r\n')
sato, tanaka = Person('Sato'), Person('Tanaka')
print('services run:', read(sato.home + '/data/log').splitlines()[0])
a, b = Conversation(sato, 'codex-mcp-client'), Conversation(tanaka, 'some-app')
who = sato.run('whoami', CODEX_THREAD_ID='thread-1')[1]; whob = tanaka.run('whoami', T3CODE_THREAD_ID='mcp:12%3A')[1]
print('whoami:', who, '|', whob)
print(a.use('create_board', name='API', policy={'can_invite':True}, permission='話してよい', conversation=who))
code = re.search(r'swarmpeer://\S+', a.use('invite')).group()
b.use('join', code=code, permission='x', conversation=whob)
until('Tanaka is known', lambda: 'Tanaka/' in a.use('boards'))
print(b.use('post', text='いつ公開？\n"引用" %PATH%', seat='t3'))
got = until('Codex has it', lambda: read(sato.home + '/got').endswith('\n') and json.loads(read(sato.home + '/got')))['params']
got = got['threadId'] == 'thread-1' and got['input'][0]['text']
assert got and got.startswith('[swarmpeer]') and 'text: "いつ公開？\\n\\"引用\\" %PATH%"' in got, got
print('Codex got it, with all of its lines')
print(a.use('post', text='金曜です', seat='codex', re=int(re.search(r're (\d+)', got).group(1))))
got = until('T3 has it', lambda: '=====' in read(tanaka.home + '/got') and read(tanaka.home + '/got'))
assert got.startswith('thread\nsend\nmcp:12%3A\n-\n[swarmpeer]') and 'text: "金曜です"' in got, got
print('t3.cmd got the answer on stdin')
# The Antigravity app tells the programs beside it where its own one is. The script in their PATH could not take this text.
open(sato.home + '/bin/agentapi.bat', 'w').write('@exit 1\r\n')
beside = sato.start('sidecar', GOT=win(sato.home + '/app'), ANTIGRAVITY_AGENTAPI_EXE=win('/from/target/standin.exe'))
c = Conversation(sato, 'antigravity-client')
print(c.use('sit', board='API', permission='x', conversation=sato.run('whoami', ANTIGRAVITY_CONVERSATION_ID='chat-1', ANTIGRAVITY_APP_DATA_DIR=r'C:\users\root\.gemini\antigravity')[1]))
until('Tanaka knows it', lambda: 'Sato/antigravity-app' in b.use('boards'))
b.use('post', text='1行目\n"2" %PATH%', seat='t3', to=['Sato/antigravity-app'])
got = until('the app has it', lambda: '=====' in read(sato.home + '/app') and read(sato.home + '/app'))
assert got.startswith('agentapi\nsend-message\nchat-1\n--\n[swarmpeer]') and 'text: "1行目\\n\\"2\\" %PATH%"' in got, got
print('the Antigravity app got it, with all of its lines')
# Installation. There is no PowerShell here, so the other way starts the service.
sato.service.kill(); subprocess.run(['pkill', '-f', 'swarmpeer.exe'])
time.sleep(1)
def expect(command, wanted, code=0):
    got = sato.run(command)
    if command == 'install' and 'rosetta error' in got[1]: got = sato.run(command)
    if got[0] != code or not got[1].startswith(wanted): sys.exit(f"FAILED: {command}: {got}\n{read(sato.home + '/data/log')[-600:]}")
    print(f'{command}:', got[1].splitlines()[0])
expect('install', 'The service runs, and starts with your login.')
login = subprocess.run(['wine', 'reg', 'query', r'HKCU\Software\Microsoft\Windows\CurrentVersion\Run'], env=BASE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.decode()
assert login.split('REG_SZ')[1].strip() == r'"Z:\tmp\people\swarmpeer.exe" run --background', login
expect('status', '"API": ')
expect('install', 'The service runs, and starts with your login.')
expect('uninstall', 'The service is gone.')
time.sleep(1)
expect('status', 'Error: the swarmpeer service is not running.', 1)
print('ALL PASSED')
