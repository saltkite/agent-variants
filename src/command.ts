// Сборка запуска варианта. Синтаксиса shell здесь нет, он весь в dialects.ts.
import { dialects, type EnvPair } from './dialects'
import type { HostProfile, Variant, VariantDraft } from './store'
import { allowsHost, isVariantId } from './store'

/** Запустить нельзя; текст показывается пользователю. */
export class BuildError extends Error {}

/** Через эту переменную env хука передаёт секрет: имя своё, чтобы профиль shell его не перебил. */
export const SECRET_ENV = 'AGENT_VARIANTS_TOKEN'
export const VARIANTS_DIR = '.orca-variants'

type Host = Pick<HostProfile, 'dialect' | 'home' | 'sep'>

export function joinPath(host: Pick<HostProfile, 'sep'>, ...parts: string[]): string {
  return parts
    .map((part, index) => (index < parts.length - 1 ? part.replace(/[\\/]+$/, '') : part))
    .join(host.sep)
}

const samePath = (a: string, b: string, host: Host): boolean => {
  const plain = (path: string): string => {
    const unified = path.replace(/[\\/]+/g, '/').replace(/\/$/, '')
    return host.sep === '\\' ? unified.toLowerCase() : unified
  }
  return plain(a) === plain(b)
}

export const envFilePath = (host: Host): string => joinPath(host, host.home, VARIANTS_DIR, '.env')

/** Каталог варианта, который плагину разрешено удалить. */
export function variantDir(variantId: string, host: Host): string {
  if (!isVariantId(variantId)) {
    throw new BuildError('Недопустимый идентификатор варианта')
  }
  return joinPath(host, host.home, VARIANTS_DIR, variantId)
}

export function configDir(variant: Pick<Variant, 'id' | 'configDirOverride'>, host: Host): string {
  if (!variant.configDirOverride) {
    return joinPath(host, variantDir(variant.id, host), 'claude')
  }
  if (samePath(variant.configDirOverride, joinPath(host, host.home, '.claude'), host)) {
    throw new BuildError('Каталог ~/.claude занят основным Claude Code. Укажите другой')
  }
  return variant.configDirOverride
}

/** Переменные варианта, кроме ключа. Пустая строка убирает значение, унаследованное от хоста. */
export function variantEnv(variant: Variant, host: Host): EnvPair[] {
  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: configDir(variant, host),
    ANTHROPIC_BASE_URL: variant.baseUrl,
    ANTHROPIC_API_KEY: '',
    // Облачный провайдер и OAuth-токен из окружения хоста увели бы запросы мимо роутера.
    CLAUDE_CODE_OAUTH_TOKEN: '',
    CLAUDE_CODE_USE_BEDROCK: '',
    CLAUDE_CODE_USE_VERTEX: '',
    CLAUDE_CODE_USE_FOUNDRY: '',
    ANTHROPIC_MODEL: variant.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: variant.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: variant.model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: variant.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: variant.smallModel || variant.model,
    CLAUDE_CODE_SUBAGENT_MODEL: variant.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ...variant.extraEnv
  }
  return Object.entries(env)
}

// Первое слово команды Orca: claude, путь к нему или то же в кавычках, в PowerShell с `&`.
const CLAUDE_WORD =
  /^\s*(?:&\s*)?(?:'[^']*claude(?:\.cmd|\.exe)?'|"[^"]*claude(?:\.cmd|\.exe)?"|[^\s'"]*claude(?:\.cmd|\.exe)?)(?=\s|$)/i

function agentCommand(variant: Variant, host: Host, base: string): string {
  const shell = dialects[host.dialect]
  const command = variant.binary
    ? `${shell.program(variant.binary)}${CLAUDE_WORD.test(base) ? base.replace(CLAUDE_WORD, '') : ''}`
    : base.trim()
  return [command, ...variant.extraArgs.map((arg) => shell.arg(arg))].join(' ')
}

export type BuiltLaunch = {
  /** Полная строка для shell хоста. Ключа в ней нет, только имя переменной. */
  command: string
  /** Что добавить в env события хука: только ключ вида `secret`. */
  env: Record<string, string>
}

/**
 * `base` — команда, которую Orca запустила бы сама. `secret` нужен только для ключа из секретов.
 *
 * Все обычные значения идут в префикс, а не в env хука: профиль shell выполняется позже env и
 * перебил бы их, а CLAUDE_CONFIG_DIR в env Orca заменяет каталогом выбранного аккаунта.
 */
export function buildLaunch(
  variant: Variant,
  host: Host,
  options: { base?: string; secret?: string | null } = {}
): BuiltLaunch {
  const isSecret = variant.token.kind === 'secret'
  if (isSecret && options.secret !== undefined && !options.secret) {
    throw new BuildError('Ключ этого варианта не сохранён. Откройте вариант и введите его')
  }
  try {
    const command = dialects[host.dialect].launch({
      configDir: configDir(variant, host),
      posixPaths: host.sep === '/',
      envFile: !isSecret && variant.loadEnvFile ? envFilePath(host) : null,
      env: variantEnv(variant, host),
      tokenFrom: variant.token.kind === 'ref' ? variant.token.name : SECRET_ENV,
      run: agentCommand(variant, host, options.base ?? 'claude')
    })
    return { command, env: isSecret && options.secret ? { [SECRET_ENV]: options.secret } : {} }
  } catch (error) {
    throw error instanceof BuildError ? error : new BuildError(errorText(error))
  }
}

export function buildCheck(variant: Variant, host: Host): string {
  const ref = variant.token.kind === 'ref' ? variant.token.name : null
  return dialects[host.dialect].check({
    url: `${variant.baseUrl}/v1/models`,
    posixPaths: host.sep === '/',
    envFile: ref && variant.loadEnvFile ? envFilePath(host) : null,
    tokenFrom: ref
  })
}

/** Команда удаления каталога варианта; путь строится здесь и не берётся из настроек. */
export function buildRemoveDir(variantId: string, host: Host): string {
  const path = variantDir(variantId, host)
  if (!path.endsWith(`${VARIANTS_DIR}${host.sep}${variantId}`)) {
    throw new BuildError('Путь каталога варианта не прошёл проверку')
  }
  return dialects[host.dialect].removeDir(path)
}

/** Черновик как вариант: id нового варианта ещё не выдан. */
export const asVariant = (draft: VariantDraft): Variant => ({ ...draft, id: draft.id ?? 'v_000000' })

/** Первый известный хост варианта, где такие значения не передать, либо null. */
export function hostProblem(draft: VariantDraft, profiles: readonly HostProfile[]): string | null {
  for (const profile of profiles) {
    if (allowsHost(draft, profile.hostId)) {
      try {
        buildLaunch(asVariant(draft), profile)
      } catch (error) {
        return `${profile.hostId}: ${errorText(error)}`
      }
    }
  }
  return null
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
