// Каждая ячейка таблицы диалектов. Те же строки в настоящих shell гоняет real-shell.test.mjs;
// cmd здесь проверяется только по тексту.
import { assert, test } from 'orca/testing'
import { DialectError, dialects, isSimpleCommand } from './dialects'

const isDialectError = (error: unknown): boolean => error instanceof DialectError
const line = {
  configDir: '/h/c',
  posixPaths: true,
  envFile: '/h/.env',
  env: [['A', "it's"], ['B', '']] as const,
  tokenFrom: 'KEY',
  run: 'claude --x'
}
const windows = { ...line, configDir: 'C:\\h\\c', posixPaths: false, envFile: 'C:\\h\\.env' }

test('posix: запуск', () => {
  assert.equal(
    dialects.posix.launch(line),
    `mkdir -p '/h/c' && chmod 700 '/h/c' && { [ ! -r '/h/.env' ] || { set -a; . '/h/.env'; set +a; }; } && : "\${KEY:?KEY is not set on this host}" && A='it'\\''s' B='' ANTHROPIC_AUTH_TOKEN="$KEY" claude --x`
  )
  assert.match(
    dialects.posix.launch({ ...line, run: 'cd x && claude' }),
    /\( export A=.* ANTHROPIC_AUTH_TOKEN="\$KEY"; cd x && claude \)$/
  )
})

test('powershell: запуск', () => {
  assert.equal(
    dialects.powershell.launch({ ...windows, envFile: null }),
    `New-Item -ItemType Directory -Force -Path 'C:\\h\\c' | Out-Null; if (-not $env:KEY) { throw 'KEY is not set on this host' }; $env:A='it''s'; $env:B=''; $env:ANTHROPIC_AUTH_TOKEN=$env:KEY; claude --x`
  )
  assert.match(dialects.powershell.launch(windows), /Get-Content -LiteralPath 'C:\\h\\\.env'/)
  assert.match(dialects.powershell.launch(line), /chmod 700 '\/h\/c'/)
})

test('cmd: запуск', () => {
  assert.equal(
    dialects.cmd.launch(windows),
    `(if not exist "C:\\h\\c" mkdir "C:\\h\\c") & (if exist "C:\\h\\.env" for /f "usebackq eol=# tokens=1* delims==" %a in ("C:\\h\\.env") do @set "%a=%b") & set "A=it's" & set "B=" & if defined KEY ((for /f "usebackq tokens=1* delims==" %a in (\`set KEY\`) do @if /i "%a"=="KEY" set "ANTHROPIC_AUTH_TOKEN=%b") & claude --x) else (echo KEY is not set on this host)`
  )
})

test('cmd отклоняет символы, которые раскрыл бы сам', () => {
  for (const char of '"%^&|<>') {
    assert.throws(() => dialects.cmd.quote(`a${char}b`), isDialectError)
  }
  assert.throws(() => dialects.cmd.launch({ ...windows, run: 'a & b' }), isDialectError)
  assert.throws(() => dialects.cmd.launch({ ...windows, env: [['A', 'x'.repeat(9000)]] }), isDialectError)
})

test('кавычки и аргументы', () => {
  assert.equal(dialects.posix.quote(`a'b$c`), `'a'\\''b$c'`)
  assert.equal(dialects.powershell.quote("a'b\u2019"), "'a''b\u2019\u2019'")
  assert.equal(dialects.cmd.arg('C:\\dir with\\'), '"C:\\dir with\\\\"')
  assert.equal(dialects.posix.arg('--flag=1'), '--flag=1')
  assert.equal(dialects.powershell.arg('a.b'), "'a.b'")
  assert.throws(() => dialects.powershell.arg('a"b'), isDialectError)
  assert.equal(dialects.powershell.program('C:\\c.exe'), "& 'C:\\c.exe'")
  for (const shell of Object.values(dialects)) {
    assert.throws(() => shell.quote('a\nrm -rf /'), isDialectError)
  }
})

test('проверка endpoint, удаление и проба', () => {
  const check = { url: 'http://h/v1/models', posixPaths: false, envFile: null, tokenFrom: 'KEY' }
  assert.match(dialects.posix.check(check), /^printf 'AVK.*\| curl .* -H @- 'http:\/\/h\/v1\/models'$/)
  assert.match(dialects.powershell.check(check), /\| curl\.exe -sS -o NUL .* -H '@-'/)
  assert.match(dialects.powershell.check({ ...check, posixPaths: true }), /\| curl -sS -o \/dev\/null/)
  assert.match(dialects.cmd.check(check), /curl -sS -o NUL .*"http:\/\/h\/v1\/models"$/)
  assert.match(dialects.posix.removeDir('/a b'), /^rm -rf '\/a b';/)
  assert.match(dialects.powershell.removeDir('C:\\a'), /^Remove-Item -Recurse -Force -LiteralPath 'C:\\a';/)
  assert.match(dialects.cmd.removeDir('C:\\a'), /^rmdir \/s \/q "C:\\a" &/)
  for (const shell of Object.values(dialects)) {
    assert.ok(shell.envProbe().includes('AV_PROBE_CMD'))
    assert.ok(!/ORCA_/.test(shell.envProbe()))
  }
})

test('простая команда отличается от составной', () => {
  assert.ok(isSimpleCommand(`claude 'a && b' "c;d"`))
  for (const command of ['a && b', 'a; b', '(a)', 'a | b', "a 'open", '']) {
    assert.ok(!isSimpleCommand(command), command)
  }
})
