// Весь синтаксис shell плагина. Чистые функции: остальной код только вызывает `dialects[...]`.
import { CONTROL_CHARS, type Dialect } from './store'

/** Значение нельзя безопасно передать в этот shell. Текст показывается пользователю. */
export class DialectError extends Error {}

export type EnvPair = readonly [name: string, value: string]

export type LaunchLine = {
  /** Каталог конфигурации, который надо создать. */
  configDir: string
  /** Хост с путями через `/` (нужен chmod), даже если shell там PowerShell. */
  posixPaths: boolean
  envFile: string | null
  env: readonly EnvPair[]
  /** Переменная хоста с ключом; без неё агент не стартует. */
  tokenFrom: string
  /** Готовая команда агента на этом диалекте. */
  run: string
}

export type CheckLine = {
  url: string
  posixPaths: boolean
  envFile: string | null
  /** null: ключ в проверке не участвует. */
  tokenFrom: string | null
}

export type DialectSpec = {
  /** Строковый литерал shell. */
  quote(value: string): string
  /** Аргумент внешней программы. */
  arg(value: string): string
  /** Путь к программе в начале команды. */
  program(path: string): string
  launch(line: LaunchLine): string
  check(line: CheckLine): string
  removeDir(path: string): string
  /** Печатает, дошли ли переменная хука AV_PROBE_ENV и переменная префикса AV_PROBE_CMD.
   *  Имена не ORCA_*: их Orca в хуке запрещает. */
  envProbe(): string
}

/** Одна строка, безопасная в bash, zsh, sh, PowerShell и cmd; раскрывается в каждом по-своему. */
export const HOST_PROBE = 'echo "AV1|$0|$HOME|%USERPROFILE%|$PSVersionTable|AV2"'

// Блок `env` в настройках проекта важнее переменных shell, поэтому «Проверить» его ищет.
const PROJECT_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json'] as const
const CURL_FORMAT = 'AVC1|%{http_code}|AVC2\\n'

// ASCII: без UTF-8 локали zsh, а с другой кодовой страницей cmd испортили бы кириллицу.
export const missingKeyText = (name: string): string => `${name} is not set on this host`
/** Служебная команда дошла до конца; в эхе самой команды этой строки нет. */
export const DONE_MARK = 'AVR|done|AVR'

function oneLine(value: string): string {
  if (CONTROL_CHARS.test(value)) {
    throw new DialectError('Значение содержит перевод строки или управляющий символ')
  }
  return value
}

/**
 * Одна команда без операторов shell вне кавычек. Только к такой можно дописать переменные
 * префиксом `ИМЯ=значение`.
 */
export function isSimpleCommand(command: string): boolean {
  let quote: string | null = null
  for (const char of command) {
    if (quote) {
      quote = char === quote ? null : quote
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (';&|<>()`\n\r'.includes(char)) {
      return false
    }
  }
  return quote === null && command.trim() !== ''
}

// ── posix: bash, zsh, sh, Git Bash ──────────────────────────────────────────────────────────

const posixQuote = (value: string): string => `'${oneLine(value).replaceAll("'", "'\\''")}'`
const posixLoadEnv = (file: string): string =>
  `{ [ ! -r ${posixQuote(file)} ] || { set -a; . ${posixQuote(file)}; set +a; }; }`

const posix: DialectSpec = {
  quote: posixQuote,
  arg: (value) => (/^[A-Za-z0-9_@%+:,./=-]+$/.test(value) ? value : posixQuote(value)),
  program: (path) => posixQuote(path),
  launch({ configDir, envFile, env, tokenFrom, run }) {
    const dir = posixQuote(configDir)
    const pairs = [
      ...env.map(([name, value]) => `${name}=${posixQuote(value)}`),
      `ANTHROPIC_AUTH_TOKEN="$${tokenFrom}"`
    ]
    return [
      `mkdir -p ${dir}`,
      `chmod 700 ${dir}`,
      ...(envFile ? [posixLoadEnv(envFile)] : []),
      `: "\${${tokenFrom}:?${missingKeyText(tokenFrom)}}"`,
      // Префикс не оставляет переменных в терминале и сохраняет функцию `claude` от Orca,
      // которая подключает статусы агента.
      isSimpleCommand(run)
        ? `${pairs.join(' ')} ${run}`
        : `( export ${pairs.join(' ')}; ${run} )`
    ].join(' && ')
  },
  check({ url, envFile, tokenFrom }) {
    const curl = `curl -sS -o /dev/null --max-time 15 -w ${posixQuote(CURL_FORMAT)}`
    const target = posixQuote(url)
    return [
      ...(envFile ? [posixLoadEnv(envFile)] : []),
      ...(tokenFrom
        ? [`printf 'AVK|%s|AVK\\n' "$([ -n "\${${tokenFrom}:-}" ] && echo 1 || echo 0)"`]
        : []),
      `printf 'AVO|%s|AVO\\n' "$(grep -qs ANTHROPIC_ ${PROJECT_SETTINGS.join(' ')} && echo 1 || echo 0)"`,
      // Заголовок идёт через stdin: аргументы curl видны всем в списке процессов.
      tokenFrom
        ? `printf 'Authorization: Bearer %s\\n' "\${${tokenFrom}:-}" | ${curl} -H @- ${target}`
        : `${curl} ${target}`
    ].join('; ')
  },
  removeDir: (path) => `rm -rf ${posixQuote(path)}; printf 'AVR|%s|AVR\\n' done`,
  envProbe: () => `AV_PROBE_CMD=1 sh -c 'echo "AVP1|$AV_PROBE_ENV|$AV_PROBE_CMD|AVP2"'`
}

// ── PowerShell: Windows PowerShell и pwsh ───────────────────────────────────────────────────

// PowerShell закрывает строку '…' и типографскими одинарными кавычками.
const psQuote = (value: string): string =>
  `'${oneLine(value).replace(/['\u2018\u2019\u201a\u201b]/g, (char) => char + char)}'`
const psLoadEnv = (file: string): string =>
  `if (Test-Path -LiteralPath ${psQuote(file)}) { Get-Content -LiteralPath ${psQuote(file)} | ForEach-Object { if ($_ -match '^([A-Za-z_]\\w*)=(.*)$') { Set-Item -LiteralPath "env:$($Matches[1])" -Value $Matches[2] } } }`

const powershell: DialectSpec = {
  quote: psQuote,
  arg(value) {
    if (value.includes('"')) {
      // Windows PowerShell и pwsh передают такой аргумент программе по-разному.
      throw new DialectError('PowerShell не передаёт программам аргументы с символом "')
    }
    return /^[A-Za-z0-9_-]+$/.test(value) ? value : psQuote(value)
  },
  program: (path) => `& ${psQuote(path)}`,
  launch({ configDir, posixPaths, envFile, env, tokenFrom, run }) {
    return [
      `New-Item -ItemType Directory -Force -Path ${psQuote(configDir)} | Out-Null`,
      ...(posixPaths ? [`chmod 700 ${psQuote(configDir)}`] : []),
      ...(envFile ? [psLoadEnv(envFile)] : []),
      `if (-not $env:${tokenFrom}) { throw ${psQuote(missingKeyText(tokenFrom))} }`,
      ...env.map(([name, value]) => `$env:${name}=${psQuote(value)}`),
      `$env:ANTHROPIC_AUTH_TOKEN=$env:${tokenFrom}`,
      run
    ].join('; ')
  },
  check({ url, posixPaths, envFile, tokenFrom }) {
    // `curl` в Windows PowerShell — псевдоним Invoke-WebRequest, а не программа.
    const curl = `${posixPaths ? 'curl' : 'curl.exe'} -sS -o ${posixPaths ? '/dev/null' : 'NUL'} --max-time 15 -w ${psQuote(CURL_FORMAT)}`
    const target = psQuote(url)
    return [
      ...(envFile ? [psLoadEnv(envFile)] : []),
      ...(tokenFrom ? [`"AVK|$([int][bool]$env:${tokenFrom})|AVK"`] : []),
      `"AVO|$(if (${PROJECT_SETTINGS.map(psQuote).join(',')} | Where-Object { Test-Path -LiteralPath $_ } | ForEach-Object { Get-Content -LiteralPath $_ } | Select-String -Quiet -Pattern ANTHROPIC_) {1} else {0})|AVO"`,
      tokenFrom
        ? `"Authorization: Bearer $env:${tokenFrom}" | ${curl} -H '@-' ${target}`
        : `${curl} ${target}`
    ].join('; ')
  },
  removeDir: (path) =>
    `Remove-Item -Recurse -Force -LiteralPath ${psQuote(path)}; "AVR|$('done')|AVR"`,
  envProbe: () =>
    `$env:AV_PROBE_CMD='1'; "AVP1|$env:AV_PROBE_ENV|$env:AV_PROBE_CMD|AVP2"`
}

// ── cmd.exe ─────────────────────────────────────────────────────────────────────────────────

/** Значение между кавычками cmd. Эти символы cmd раскрывает или разбирает и внутри кавычек. */
function cmdSafe(value: string): string {
  if (/["%^&|<>]/.test(oneLine(value))) {
    throw new DialectError('cmd не принимает в значениях символы " % ^ & | < >')
  }
  return value
}
const cmdQuote = (value: string): string => `"${cmdSafe(value)}"`
const cmdSet = (name: string, value: string): string => `set "${name}=${cmdSafe(value)}"`
const cmdLoadEnv = (file: string): string =>
  `(if exist ${cmdQuote(file)} for /f "usebackq eol=# tokens=1* delims==" %a in (${cmdQuote(file)}) do @set "%a=%b")`

const cmd: DialectSpec = {
  quote: cmdQuote,
  arg(value) {
    if (/^[A-Za-z0-9_:./\\=+-]+$/.test(value)) {
      return value
    }
    // Обратная черта перед закрывающей кавычкой экранировала бы её для программы.
    return cmdQuote(value).replace(/(\\+)"$/, '$1$1"')
  },
  program: (path) => cmdQuote(path),
  launch({ configDir, envFile, env, tokenFrom, run }) {
    if (!isSimpleCommand(run)) {
      throw new DialectError('Команда агента слишком сложная для cmd')
    }
    // cmd раскрывает %ИМЯ% до выполнения всей строки, то есть до загрузки .env. Поэтому ключ
    // читается во время выполнения из вывода `set ИМЯ`; и разбора значения тогда нет.
    const copyToken = `(for /f "usebackq tokens=1* delims==" %a in (\`set ${tokenFrom}\`) do @if /i "%a"=="${tokenFrom}" set "ANTHROPIC_AUTH_TOKEN=%b")`
    const line = [
      `(if not exist ${cmdQuote(configDir)} mkdir ${cmdQuote(configDir)})`,
      ...(envFile ? [cmdLoadEnv(envFile)] : []),
      ...env.map(([name, value]) => cmdSet(name, value)),
      `if defined ${tokenFrom} (${copyToken} & ${run}) else (echo ${missingKeyText(tokenFrom)})`
    ].join(' & ')
    if (line.length > 8000) {
      throw new DialectError('Команда длиннее, чем принимает cmd (8191 символ)')
    }
    return line
  },
  check({ url, envFile, tokenFrom }) {
    return [
      ...(envFile ? [cmdLoadEnv(envFile)] : []),
      ...(tokenFrom
        ? [`(if defined ${tokenFrom} (echo AVK^|1^|AVK) else (echo AVK^|0^|AVK))`]
        : []),
      `(findstr /m ANTHROPIC_ ${PROJECT_SETTINGS.map((file) => file.replaceAll('/', '\\')).join(' ')} >nul 2>nul && echo AVO^|1^|AVO)`,
      // Без ключа: передать его curl мимо командной строки cmd надёжно не умеет.
      `curl -sS -o NUL --max-time 15 -w "${CURL_FORMAT}" ${cmdQuote(url)}`
    ].join(' & ')
  },
  removeDir: (path) => `rmdir /s /q ${cmdQuote(path)} & echo AVR^|done^|AVR`,
  envProbe: () => 'set "AV_PROBE_CMD=1" & set AV_PROBE_ & echo AVP^|END'
}

export const dialects: Record<Dialect, DialectSpec> = { posix, powershell, cmd }
