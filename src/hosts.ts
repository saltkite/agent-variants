// Хосты: их имена, проба shell в реальном терминале и чтение её вывода.
import type { OrcaWorkerApi } from 'orca/worker'
import { HOST_PROBE } from './dialects'
import { CONTROL_CHARS, type Dialect, type HostProfile, type LaunchVia } from './store'

/** Рабочее пространство на сервере, о котором Orca не сообщила плагину, какой это хост. */
export const UNKNOWN_HOST = 'remote'

/** Пределы ожидания; тесты их уменьшают. */
export const timing = { probeMs: 10_000, checkMs: 25_000, pollMs: 250, pendingMs: 10_000 }

export type DetectedHost = Pick<HostProfile, 'dialect' | 'home' | 'sep'>

const WINDOWS_PATH = /^([A-Za-z]:[\\/]|\\\\)/
const WSL_PATH = /^(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/]([^\\/]+)/i

export function hostHome(dialect: Dialect, home: string): DetectedHost | null {
  const path = home.trim()
  const windows = WINDOWS_PATH.test(path)
  const fits = dialect === 'posix' ? path.startsWith('/') : dialect === 'cmd' ? windows : windows || path.startsWith('/')
  return fits && !CONTROL_CHARS.test(path) ? { dialect, home: path, sep: windows ? '\\' : '/' } : null
}

/** Поля строки пробы → диалект и home; эхо самой команды и чужой вывод дают null. */
function readProbeLine(line: string): DetectedHost | null {
  const text = line.trim().replace(/^"/, '').replace(/"$/, '')
  if (!text.startsWith('AV1|') || !text.endsWith('|AV2')) {
    return null
  }
  const fields = text.split('|')
  if (fields.length !== 6) {
    return null
  }
  const [, , home = '', userProfile = '', psTable = ''] = fields
  if (psTable.includes('PSVersionHashTable')) {
    return hostHome('powershell', home)
  }
  // Нераскрытый %USERPROFILE% рядом с $HOME — это эхо команды, а не её вывод.
  return home === '$HOME' ? hostHome('cmd', userProfile) : hostHome('posix', home)
}

/** Ответ пробы в выводе терминала. Узкий терминал мог разбить строку, поэтому склеиваем соседние. */
export function parseHostProbe(lines: readonly string[]): DetectedHost | null {
  for (let start = lines.length - 1; start >= 0; start -= 1) {
    if (!/^\s*"?AV1\|/.test(lines[start] ?? '')) {
      continue
    }
    let joined = ''
    for (const line of lines.slice(start, start + 8)) {
      joined += line
      const found = readProbeLine(joined)
      if (found) {
        return found
      }
    }
  }
  return null
}

/** Хост из id рабочего пространства вида `identity:wt2:<хост>:<экземпляр>`. */
export function hostFromWorkspaceId(workspaceId: string): string | null {
  const match = /^identity:wt2:(.+):[^:]+$/.exec(workspaceId)
  if (!match?.[1]) {
    return null
  }
  try {
    return decodeURIComponent(match[1])
  } catch {
    return null
  }
}

/** Ключ профиля: у проектов в WSL hostId тоже `local`, но shell и home другие. */
export function profileKey(hostId: string, workspacePath: string): string {
  const distro = WSL_PATH.exec(workspacePath)?.[1]
  return distro ? `${hostId}#wsl:${distro}` : hostId
}

export function hostLabel(hostId: string): string {
  if (hostId === 'local') {
    return 'Этот компьютер'
  }
  if (hostId === UNKNOWN_HOST) {
    return 'Удалённый сервер'
  }
  const at = hostId.indexOf(':')
  let name = hostId.slice(at + 1)
  try {
    name = decodeURIComponent(name)
  } catch {
    // Показываем как есть.
  }
  return hostId.startsWith('ssh:')
    ? `${name} (SSH)`
    : hostId.startsWith('runtime:')
      ? `${name} (сервер Orca)`
      : hostId
}

/**
 * Хук выполняет Orca на компьютере с плагином. На серверах Orca (`runtime:`) агентов запускает
 * их собственный процесс без плагинов, там хук не сработал бы и claude ушёл бы на подписку.
 */
export function defaultVia(hostId: string): LaunchVia {
  return hostId === 'local' || hostId.startsWith('ssh:') ? 'hook' : 'terminal'
}

/** Читает терминал, пока `parse` не даст ответ; null, если время вышло. */
export async function readTerminalUntil<T>(
  orca: OrcaWorkerApi,
  terminalId: string,
  parse: (lines: readonly string[]) => T | null,
  timeoutMs: number
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const { lines } = await orca.host.call('terminal.read', { terminalId, maxLines: 200 })
    const found = parse(lines)
    if (found !== null || Date.now() >= deadline) {
      return found
    }
    await new Promise((resolve) => setTimeout(resolve, timing.pollMs))
  }
}

/** Выполняет строку в служебном терминале, разбирает вывод и всегда закрывает терминал. */
export async function runInTerminal<T>(
  orca: OrcaWorkerApi,
  input: { workspaceId: string; title: string; command: string; timeoutMs: number },
  parse: (lines: readonly string[]) => T | null
): Promise<T | null> {
  const { terminalId } = await orca.host.call('terminal.create', {
    workspaceId: input.workspaceId,
    title: input.title,
    command: input.command
  })
  try {
    return await readTerminalUntil(orca, terminalId, parse, input.timeoutMs)
  } finally {
    await orca.host.call('terminal.close', { terminalId }).catch(() => undefined)
  }
}

export const detectHost = (orca: OrcaWorkerApi, workspaceId: string): Promise<DetectedHost | null> =>
  runInTerminal(
    orca,
    { workspaceId, title: 'Agent Variants: проверка shell', command: HOST_PROBE, timeoutMs: timing.probeMs },
    parseHostProbe
  )
