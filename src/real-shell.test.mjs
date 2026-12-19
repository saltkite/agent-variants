// Прогоняет собранные команды в настоящих shell с поддельным `claude`, который печатает своё
// окружение. Отсутствующий shell пропускается. Пути можно задать: AV_ZSH, AV_PWSH.
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { buildCheck, buildLaunch, buildRemoveDir } from './command.ts'
import { HOST_PROBE, dialects } from './dialects.ts'
import { parseHostProbe } from './hosts.ts'

const root = mkdtempSync(join(tmpdir(), 'agent-variants-'))
after(() => rmSync(root, { recursive: true, force: true }))
// Пробел, кавычка и $ в домашней папке: пути тоже проходят через кавычки.
const home = join(root, "ho me's $x")
const bin = join(root, 'bin')
mkdirSync(join(home, '.orca-variants'), { recursive: true })
mkdirSync(bin)
writeFileSync(
  join(bin, 'claude'),
  `#!${process.execPath}\nconsole.log('FAKE' + JSON.stringify({ args: process.argv.slice(2), env: process.env }))\n`
)
chmodSync(join(bin, 'claude'), 0o755)
writeFileSync(join(home, '.orca-variants', '.env'), '# comment\nFILE_KEY=from-file=1\n')

const onPath = (name) =>
  (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, name)).find((path) => existsSync(path))
const shells = [
  { name: 'bash', path: onPath('bash'), dialect: 'posix', argv: (c) => ['--norc', '-c', c] },
  { name: 'zsh', path: process.env.AV_ZSH ?? onPath('zsh'), dialect: 'posix', argv: (c) => ['-f', '-c', c] },
  { name: 'sh', path: onPath('sh'), dialect: 'posix', argv: (c) => ['-c', c] },
  { name: 'pwsh', path: process.env.AV_PWSH ?? onPath('pwsh'), dialect: 'powershell', argv: (c) => ['-NoProfile', '-NonInteractive', '-Command', c] }
]

const KEY = `k e'y"$HOME\`id\`%PATH%&|;\\`
const HOSTILE = {
  ANTHROPIC_API_KEY: 'host-key',
  ANTHROPIC_BASE_URL: 'https://wrong.example',
  CLAUDE_CODE_OAUTH_TOKEN: 'host-oauth',
  CLAUDE_CODE_USE_BEDROCK: '1'
}
function run(shell, command, env = {}, cwd = root) {
  return new Promise((resolve) => {
    execFile(
      shell.path,
      shell.argv(command),
      { cwd, timeout: 60_000, env: { PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin`, HOME: home, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1', ...HOSTILE, ...env } },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr })
    )
  })
}
const started = (out) => {
  const line = out.stdout.split('\n').find((text) => text.startsWith('FAKE'))
  return line ? JSON.parse(line.slice(4)) : null
}
const variant = (over = {}) => ({
  id: 'v_abc123', name: 'T', baseAgent: 'claude', hosts: ['*'], baseUrl: 'http://127.0.0.1:1/a$b', model: "m'o d$el",
  token: { kind: 'ref', name: 'MY_KEY' }, extraEnv: { X_ONE: ` it's "q" $HOME \`id\` \u2019; ` },
  extraArgs: ['--flag', "a b's $HOME"], ...over
})

for (const shell of shells) {
  const host = { dialect: shell.dialect, home, sep: '/' }
  const t = (name, fn) => test(`${shell.name}: ${name}`, { skip: !shell.path, concurrency: true }, fn)

  t('доставляет все значения без искажений и гасит окружение хоста', async () => {
    const out = await run(shell, buildLaunch(variant(), host).command, { MY_KEY: KEY })
    const agent = started(out)
    assert.ok(agent, out.stderr)
    assert.deepEqual(agent.args, ['--flag', "a b's $HOME"])
    assert.equal(agent.env.ANTHROPIC_AUTH_TOKEN, KEY)
    assert.equal(agent.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1/a$b')
    assert.equal(agent.env.ANTHROPIC_MODEL, "m'o d$el")
    assert.equal(agent.env.X_ONE, ` it's "q" $HOME \`id\` \u2019; `)
    assert.equal(agent.env.CLAUDE_CONFIG_DIR, join(home, '.orca-variants', 'v_abc123', 'claude'))
    for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK']) {
      assert.ok(!agent.env[name], `${name} протёк с хоста`)
    }
    assert.equal(statSync(agent.env.CLAUDE_CONFIG_DIR).mode & 0o777, 0o700)
  })
  t('без ключа агент не стартует и имя переменной названо', async () => {
    const out = await run(shell, buildLaunch(variant({ id: 'v_nokey1' }), host).command)
    assert.equal(started(out), null)
    assert.match(out.stderr + out.stdout, /MY_KEY is not set/)
  })
  t('секрет берётся из env хука, без него агент не стартует', async () => {
    const built = buildLaunch(variant({ token: { kind: 'secret' } }), host, { secret: KEY })
    assert.ok(!built.command.includes('k e'))
    assert.equal(started(await run(shell, built.command, built.env)).env.ANTHROPIC_AUTH_TOKEN, KEY)
    assert.equal(started(await run(shell, built.command)), null)
  })
  t('читает ключ из .env на хосте', async () => {
    const v = variant({ token: { kind: 'ref', name: 'FILE_KEY' }, loadEnvFile: true })
    assert.equal(started(await run(shell, buildLaunch(v, host).command)).env.ANTHROPIC_AUTH_TOKEN, 'from-file=1')
  })
  t('сохраняет аргументы Orca и путь к CLI', async () => {
    const v = variant({ binary: join(bin, 'claude') })
    const agent = started(await run(shell, buildLaunch(v, host, { base: 'claude --from-orca' }).command, { MY_KEY: 'k' }))
    assert.deepEqual(agent.args, ['--from-orca', '--flag', "a b's $HOME"])
  })
  t('проба определяет диалект и home', async () => {
    const out = await run(shell, HOST_PROBE)
    assert.deepEqual(parseHostProbe(out.stdout.split('\n')), { dialect: shell.dialect, home, sep: '/' })
  })
  t('проба env различает дошедшую и потерянную переменную', async () => {
    assert.match((await run(shell, dialects[shell.dialect].envProbe(), { AV_PROBE_ENV: '1' })).stdout, /AVP1\|1\|1\|AVP2/)
    assert.match((await run(shell, dialects[shell.dialect].envProbe())).stdout, /AVP1\|\|1\|AVP2/)
  })
  t('проверка endpoint не показывает ключ в аргументах curl', async () => {
    const { createServer } = await import('node:http')
    let seen = null
    const server = createServer((req, res) => {
      seen = { url: req.url, auth: req.headers.authorization }
      res.statusCode = 401
      res.end('{}')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const v = variant({ baseUrl: `http://127.0.0.1:${server.address().port}` })
    const command = buildCheck(v, host)
    const out = await run(shell, command, { MY_KEY: 'plain-key' })
    server.close()
    assert.deepEqual(seen, { url: '/v1/models', auth: 'Bearer plain-key' }, out.stderr)
    assert.match(out.stdout, /AVK\|1\|AVK/)
    assert.match(out.stdout, /AVO\|0\|AVO/)
    assert.match(out.stdout, /AVC1\|401\|AVC2/)
    assert.ok(!out.stdout.includes('plain-key'))
  })
  t('замечает ANTHROPIC_* в настройках проекта', async () => {
    const project = mkdtempSync(join(root, 'project-'))
    mkdirSync(join(project, '.claude'))
    writeFileSync(join(project, '.claude', 'settings.local.json'), '{"env":{"ANTHROPIC_MODEL":"x"}}')
    const out = await run(shell, buildCheck(variant(), host), { MY_KEY: 'k' }, project)
    assert.match(out.stdout, /AVO\|1\|AVO/)
  })
  t('удаляет только каталог варианта', async () => {
    const id = `v_remove${shell.name}`
    const dir = join(home, '.orca-variants', id)
    mkdirSync(join(dir, 'claude'), { recursive: true })
    assert.match((await run(shell, buildRemoveDir(id, host))).stdout, /AVR\|done\|AVR/)
    assert.ok(!existsSync(dir))
    assert.ok(existsSync(join(home, '.orca-variants', '.env')))
  })
}

// В терминале Orca shell интерактивный: там `:?` не завершает shell, а только обрывает строку.
for (const [name, path, argv] of [
  ['bash', onPath('bash'), ['--norc', '--noprofile', '-i']],
  ['zsh', process.env.AV_ZSH ?? onPath('zsh'), ['-f', '-i']]
]) {
  test(`${name} -i: без ключа строка обрывается, терминал остаётся рабочим`, { skip: !path }, () => {
    const { command } = buildLaunch(variant({ id: 'v_inter1' }), { dialect: 'posix', home, sep: '/' })
    const out = execFileSync(path, argv, {
      input: `${command}\necho STILL-$((40+2))\nexit 0\n`,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TERM: 'dumb' },
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf8'
    })
    assert.ok(!out.includes('FAKE'))
    assert.match(out, /STILL-42/)
  })
}
