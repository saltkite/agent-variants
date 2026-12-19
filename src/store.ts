// Типы данных плагина, разбор хранилища и проверка формы. Чистые функции: без вызовов Orca.

export type Dialect = 'posix' | 'powershell' | 'cmd'
/** `hook`: agent.launch с подменой команды в хуке. `terminal`: обычный терминал с командой. */
export type LaunchVia = 'hook' | 'terminal'

export type HostProfile = {
  hostId: string
  dialect: Dialect
  home: string
  sep: '/' | '\\'
  detectedAt: number
  /** Задан пользователем: проверка его не перезаписывает. */
  manual?: boolean
  /** Каким способом запускать; без значения решает `defaultVia`. */
  via?: LaunchVia
  /** Итог проверки хоста: сработал ли хук и дошёл ли его env до процесса. */
  check?: { hook: boolean; env: boolean; at: number }
}

export type TokenSource = { kind: 'secret' } | { kind: 'ref'; name: string }
export type FavoriteSlot = 1 | 2 | 3 | 4 | 5

export type Variant = {
  id: string
  name: string
  baseAgent: 'claude'
  /** hostId из project.list или ['*']. */
  hosts: string[]
  baseUrl: string
  model: string
  smallModel?: string
  token: TokenSource
  /** Загружать <home>/.orca-variants/.env на хосте перед запуском. */
  loadEnvFile?: boolean
  extraEnv: Record<string, string>
  extraArgs: string[]
  binary?: string
  configDirOverride?: string
  favorite?: FavoriteSlot
}
/** Вариант из формы: у нового ещё нет id. */
export type VariantDraft = Omit<Variant, 'id'> & { id?: string }

export type Store = {
  version: 1
  variants: Variant[]
  lastVariantId?: string
  /** Ключ даёт `profileKey`: на одном hostId бывают и Windows, и WSL. */
  hosts: Record<string, HostProfile>
}

export const STORE_KEY = 'store'
export const ALL_HOSTS = '*'
export const FAVORITE_SLOTS: readonly FavoriteSlot[] = [1, 2, 3, 4, 5]

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const VARIANT_ID = /^v_[a-z0-9]{6,32}$/
// Управляющий символ (перевод строки, Esc) нажал бы клавишу в терминале.
// oxlint-disable-next-line no-control-regex
export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/** Этими переменными управляет плагин: иначе вариант мог бы уйти на подписку или к чужому провайдеру. */
export const MANAGED_ENV: ReadonlySet<string> = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AGENT_VARIANTS_TOKEN'
])

export const secretKey = (variantId: string): string => `token:${variantId}`

export function isVariantId(value: unknown): value is string {
  return typeof value === 'string' && VARIANT_ID.test(value)
}

export function newVariantId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10))
  return `v_${Array.from(bytes, (byte) => (byte % 36).toString(36)).join('')}`
}

export function emptyStore(): Store {
  return { version: 1, variants: [], hosts: {} }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText)
const optionalText = (value: unknown): value is string | undefined =>
  value === undefined || isText(value)

function isToken(value: unknown): value is TokenSource {
  return (
    isRecord(value) &&
    (value.kind === 'secret' ||
      (value.kind === 'ref' && isText(value.name) && ENV_NAME.test(value.name)))
  )
}

function isVariant(value: unknown): value is Variant {
  return (
    isRecord(value) &&
    isVariantId(value.id) &&
    isText(value.name) &&
    value.baseAgent === 'claude' &&
    isTextList(value.hosts) &&
    isText(value.baseUrl) &&
    isText(value.model) &&
    optionalText(value.smallModel) &&
    isToken(value.token) &&
    (value.loadEnvFile === undefined || typeof value.loadEnvFile === 'boolean') &&
    isRecord(value.extraEnv) &&
    Object.values(value.extraEnv).every(isText) &&
    isTextList(value.extraArgs) &&
    optionalText(value.binary) &&
    optionalText(value.configDirOverride) &&
    (value.favorite === undefined || FAVORITE_SLOTS.some((slot) => slot === value.favorite))
  )
}

export const isDialect = (value: unknown): value is Dialect =>
  value === 'posix' || value === 'powershell' || value === 'cmd'

function isHostProfile(value: unknown): value is HostProfile {
  return (
    isRecord(value) &&
    isText(value.hostId) &&
    isDialect(value.dialect) &&
    isText(value.home) &&
    (value.sep === '/' || value.sep === '\\') &&
    typeof value.detectedAt === 'number' &&
    (value.via === undefined || value.via === 'hook' || value.via === 'terminal') &&
    (value.check === undefined ||
      (isRecord(value.check) &&
        typeof value.check.hook === 'boolean' &&
        typeof value.check.env === 'boolean'))
  )
}

/**
 * Хранилище как есть. `problem` значит, что часть данных не прочиталась: вызывающий обязан
 * сохранить копию исходного значения, прежде чем писать новое.
 */
export function parseStore(raw: unknown): { store: Store; problem: string | null } {
  if (raw === null || raw === undefined) {
    return { store: emptyStore(), problem: null }
  }
  if (!isRecord(raw)) {
    return { store: emptyStore(), problem: 'хранилище повреждено' }
  }
  if (raw.version !== 1) {
    return { store: emptyStore(), problem: `неизвестная версия хранилища: ${String(raw.version)}` }
  }
  const rawVariants = Array.isArray(raw.variants) ? raw.variants : []
  const variants = rawVariants.filter(isVariant)
  const rawHosts = isRecord(raw.hosts) ? Object.entries(raw.hosts) : []
  const hosts: Record<string, HostProfile> = {}
  for (const [key, profile] of rawHosts) {
    if (isHostProfile(profile)) {
      hosts[key] = profile
    }
  }
  const lost = rawVariants.length - variants.length
  const broken =
    !Array.isArray(raw.variants) || lost > 0 || rawHosts.length !== Object.keys(hosts).length
  return {
    store: {
      version: 1,
      variants,
      hosts,
      ...(isVariantId(raw.lastVariantId) ? { lastVariantId: raw.lastVariantId } : {})
    },
    problem: !broken
      ? null
      : lost > 0
        ? `не прочитано вариантов: ${lost}`
        : 'часть данных хранилища повреждена'
  }
}

export function allowsHost(variant: Pick<Variant, 'hosts'>, hostId: string): boolean {
  return variant.hosts.includes(ALL_HOSTS) || variant.hosts.includes(hostId)
}

/** Черновик без лишних пробелов и пустых полей; `$ИМЯ` сохраняется как `ИМЯ`. */
export function normalizeDraft(draft: VariantDraft): VariantDraft {
  const optional = (value: string | undefined): string | undefined => value?.trim() || undefined
  const smallModel = optional(draft.smallModel)
  const binary = optional(draft.binary)
  const configDirOverride = optional(draft.configDirOverride)
  return {
    ...(draft.id ? { id: draft.id } : {}),
    name: draft.name.trim(),
    baseAgent: 'claude',
    hosts: draft.hosts.includes(ALL_HOSTS) ? [ALL_HOSTS] : [...new Set(draft.hosts)],
    baseUrl: draft.baseUrl.trim().replace(/\/+$/, ''),
    model: draft.model.trim(),
    ...(smallModel ? { smallModel } : {}),
    token:
      draft.token.kind === 'secret'
        ? { kind: 'secret' }
        : { kind: 'ref', name: draft.token.name.trim().replace(/^\$/, '') },
    ...(draft.loadEnvFile ? { loadEnvFile: true } : {}),
    extraEnv: { ...draft.extraEnv },
    extraArgs: [...draft.extraArgs],
    ...(binary ? { binary } : {}),
    ...(configDirOverride ? { configDirOverride } : {}),
    ...(draft.favorite ? { favorite: draft.favorite } : {})
  }
}

export type DraftField =
  | 'name'
  | 'hosts'
  | 'baseUrl'
  | 'model'
  | 'smallModel'
  | 'token'
  | 'extraEnv'
  | 'extraArgs'
  | 'binary'
  | 'configDirOverride'
  | 'form'
export type DraftErrors = Partial<Record<DraftField, string>>

function baseUrlError(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'Нужен полный адрес, например http://127.0.0.1:4000'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'Адрес должен начинаться с http:// или https://'
  }
  if (url.username || url.password) {
    return 'Уберите логин и пароль из адреса: ключ задаётся отдельно'
  }
  if (url.search || url.hash) {
    return 'Уберите из адреса всё после ? или #'
  }
  if (/\/v1$/.test(url.pathname)) {
    return 'Уберите /v1 на конце: Claude Code добавит его сам'
  }
  return /\s/.test(value) || CONTROL_CHARS.test(value) ? 'В адресе не должно быть пробелов' : null
}

/** Почему имя нельзя задать в доп. переменных, либо null. */
export function extraEnvNameError(name: string): string | null {
  const upper = name.toUpperCase()
  if (!ENV_NAME.test(name)) {
    return `Недопустимое имя переменной: ${name || '(пусто)'}`
  }
  if (MANAGED_ENV.has(upper)) {
    return `${name} задаёт сам плагин`
  }
  // Orca отбрасывает всё изменение запуска, если в нём есть ORCA_*.
  return upper.startsWith('ORCA_') ? `${name}: имена ORCA_* заняты самой Orca` : null
}

/** Ошибки черновика по полям; пустой объект, если его можно сохранить. */
export function validateDraft(
  draft: VariantDraft,
  context: { variants: readonly Variant[]; hasSecret: boolean; secretsAvailable: boolean }
): DraftErrors {
  const errors: DraftErrors = {}
  if (!draft.name) {
    errors.name = 'Введите название'
  } else if (draft.name.length > 60 || CONTROL_CHARS.test(draft.name)) {
    errors.name = 'Не длиннее 60 символов и в одну строку'
  } else if (
    context.variants.some(
      (other) => other.id !== draft.id && other.name.toLowerCase() === draft.name.toLowerCase()
    )
  ) {
    errors.name = 'Вариант с таким названием уже есть'
  }
  if (draft.hosts.length === 0) {
    errors.hosts = 'Выберите хотя бы один хост'
  }
  const urlError = baseUrlError(draft.baseUrl)
  if (urlError) {
    errors.baseUrl = urlError
  }
  if (!draft.model) {
    errors.model = 'Введите имя модели'
  }
  for (const field of ['model', 'smallModel', 'binary', 'configDirOverride'] as const) {
    if (CONTROL_CHARS.test(draft[field] ?? '')) {
      errors[field] = 'Значение должно быть в одну строку'
    }
  }
  if (draft.configDirOverride && !/^(\/|[A-Za-z]:[\\/])/.test(draft.configDirOverride)) {
    errors.configDirOverride = 'Нужен абсолютный путь на хосте'
  }
  if (draft.token.kind === 'ref') {
    if (!draft.token.name) {
      errors.token = 'Укажите имя переменной с ключом'
    } else if (!ENV_NAME.test(draft.token.name) || draft.token.name.length > 64) {
      // Значение не повторяем: сюда могли по ошибке вставить сам ключ.
      errors.token = 'Здесь нужно имя переменной, например DEEPSEEK_KEY, а не сам ключ'
    }
  } else if (!context.secretsAvailable) {
    errors.token = 'На этом компьютере нет хранилища ключей ОС. Используйте переменную на хосте'
  } else if (!context.hasSecret) {
    errors.token = 'Введите ключ'
  }
  const names = Object.keys(draft.extraEnv)
  const envError =
    names.map(extraEnvNameError).find(Boolean) ??
    (names.length > 40 ? 'Не больше 40 переменных' : null) ??
    (Object.values(draft.extraEnv).some((value) => CONTROL_CHARS.test(value))
      ? 'Значения должны быть в одну строку'
      : null)
  if (envError) {
    errors.extraEnv = envError
  }
  if (draft.extraArgs.some((arg) => CONTROL_CHARS.test(arg))) {
    errors.extraArgs = 'Аргументы должны быть в одну строку'
  }
  return errors
}

/** `ИМЯ=значение` построчно; пустые строки и строки с # пропускаются. */
export function parseEnvText(text: string): { env: Record<string, string>; error: string | null } {
  const env: Record<string, string> = {}
  let error: string | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const at = line.indexOf('=')
    const name = (at < 0 ? line : line.slice(0, at)).trim()
    const problem = at < 0 ? `Нет знака = в строке «${name}»` : extraEnvNameError(name)
    if (problem) {
      error ??= problem
    } else {
      env[name] = line.slice(at + 1).trim()
    }
  }
  return { env, error }
}

export const formatEnvText = (env: Record<string, string>): string =>
  Object.entries(env)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n')

/** Делит строку на аргументы; '…' и "…" сохраняют пробелы, других правил shell нет. */
export function parseArgsText(text: string): { args: string[]; error: string | null } {
  const args: string[] = []
  let current = ''
  let started = false
  let quote: string | null = null
  for (const char of text) {
    if (quote) {
      if (char === quote) {
        quote = null
      } else {
        current += char
      }
    } else if (char === '"' || char === "'") {
      quote = char
      started = true
    } else if (/\s/.test(char)) {
      if (started) {
        args.push(current)
      }
      current = ''
      started = false
    } else {
      current += char
      started = true
    }
  }
  if (started) {
    args.push(current)
  }
  return { args, error: quote ? 'Не закрыта кавычка' : null }
}

export const formatArgsText = (args: readonly string[]): string =>
  args
    .map((arg) =>
      arg !== '' && !/[\s'"]/.test(arg)
        ? arg
        : arg.includes('"')
          ? arg
              .split('"')
              .map((part) => (part ? `"${part}"` : ''))
              .join(`'"'`)
          : `"${arg}"`
    )
    .join(' ')
