// Запуск вариантов. Правило: если вариант запустить не удалось, claude на подписке вместо него
// работать не остаётся.
import type { HookContinue, OrcaWorkerApi, PluginHooks } from 'orca/worker'
import { buildCheck, buildLaunch, buildRemoveDir, errorText, type BuiltLaunch } from './command'
import { dialects, DONE_MARK } from './dialects'
import {
  defaultVia,
  detectHost,
  hostFromWorkspaceId,
  hostLabel,
  profileKey,
  readTerminalUntil,
  runInTerminal,
  timing,
  UNKNOWN_HOST
} from './hosts'
import type { ActionResult } from './protocol'
import type { Repository } from './repository'
import { allowsHost, secretKey, type HostProfile, type LaunchVia, type Variant } from './store'

type LaunchEvent = PluginHooks['agent.launch.before']['event']
type LaunchDecision = HookContinue | { deny: string } | undefined

export type Workspace = {
  id: string
  name: string
  hostId: string
  /** Пустой, если рабочего пространства нет в списке Orca. */
  path: string
  projectId: string | null
  kind: 'worktree' | 'folder'
}

/** Запуск через хук, который плагин начал и ждёт. */
type Pending = {
  expiresAt: number
  matches(event: LaunchEvent): boolean
  build(command: string): BuiltLaunch
  claimed: boolean
  terminalId?: string
  refusal?: string
}

class LaunchError extends Error {
  constructor(
    message: string,
    readonly command?: string
  ) {
    super(message)
  }
}

const done = (message: string): ActionResult => ({ ok: true, message })
const samePath = (a: string, b: string): boolean => {
  const plain = (path: string): string => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return plain(a) === plain(b)
}

/** Хук называет рабочее пространство иначе, чем workspace.list: `<проект>::<путь>`, а не `identity:…`. */
export function isSameWorkspace(
  eventId: string | null,
  workspace: Pick<Workspace, 'id' | 'path'>
): boolean {
  if (eventId === null || eventId === workspace.id) {
    return eventId !== null
  }
  const at = eventId.indexOf('::')
  if (at >= 0 && workspace.path) {
    return samePath(eventId.slice(at + 2), workspace.path)
  }
  // У папок id везде одинаковый, поэтому несовпавший `folder:` — точно другое пространство.
  // Остальные id сравнимы, только если записаны в одной форме.
  if (eventId.startsWith('folder:') || workspace.id.startsWith('folder:')) {
    return false
  }
  return eventId.startsWith('identity:') !== workspace.id.startsWith('identity:')
}

export class Launcher {
  private pending: Pending | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly repository: Repository
  ) {}

  /** Решает сразу, без ожиданий: на хук Orca даёт 2 секунды. Чужие запуски не трогает. */
  onAgentLaunch(
    event: LaunchEvent,
    next: (event?: LaunchEvent) => HookContinue
  ): LaunchDecision {
    const pending = this.pending
    if (
      !pending ||
      event.agent !== 'claude' ||
      Date.now() >= pending.expiresAt ||
      !pending.matches(event)
    ) {
      return undefined
    }
    this.pending = null
    pending.claimed = true
    pending.terminalId = event.terminalId
    try {
      const built = pending.build(event.command)
      return next({ ...event, command: built.command, env: { ...event.env, ...built.env } })
    } catch (error) {
      pending.refusal = errorText(error)
      // Причину длиннее 500 символов Orca отбросила бы вместе с отказом.
      return { deny: pending.refusal.slice(0, 400) || 'запуск варианта отменён' }
    }
  }

  async workspaces(): Promise<Workspace[]> {
    const { workspaces } = await this.orca.host.call('workspace.list')
    return workspaces.map((row) => ({
      id: row.id,
      name: row.name,
      hostId: row.hostId ?? 'local',
      path: row.path,
      projectId: row.projectId ?? null,
      kind: row.kind
    }))
  }

  /** Рабочее пространство, открытое в Orca. */
  async current(): Promise<Workspace | null> {
    const context = await this.orca.host.call('workspace.readContext')
    const id = context?.workspaceId
    if (!context || !id) {
      return null
    }
    return (
      (await this.workspaces()).find((row) => row.id === id) ?? {
        id,
        name: context.displayName,
        hostId: hostFromWorkspaceId(id) ?? UNKNOWN_HOST,
        path: '',
        projectId: null,
        kind: 'folder'
      }
    )
  }

  async profile(workspace: Workspace): Promise<HostProfile | null> {
    return (await this.repository.read()).hosts[profileKey(workspace.hostId, workspace.path)] ?? null
  }

  async saveProfile(workspace: Workspace, profile: HostProfile): Promise<HostProfile> {
    const key = profileKey(workspace.hostId, workspace.path)
    await this.repository.update((store) => ({ ...store, hosts: { ...store.hosts, [key]: profile } }))
    return profile
  }

  /** Определяет shell и home в настоящем терминале и запоминает их. */
  async detect(workspace: Workspace): Promise<HostProfile> {
    const host = hostLabel(workspace.hostId)
    const found = await detectHost(this.orca, workspace.id).catch((error: unknown) => {
      throw new LaunchError(
        `${host}: Orca не дала плагину открыть терминал (${errorText(error)}). Задайте shell и домашнюю папку вручную`
      )
    })
    if (!found) {
      throw new LaunchError(`${host}: не удалось определить shell. Задайте его вручную`)
    }
    const previous = await this.profile(workspace)
    return this.saveProfile(workspace, {
      ...found,
      hostId: workspace.hostId,
      detectedAt: Date.now(),
      ...(previous?.via ? { via: previous.via } : {}),
      ...(previous?.check ? { check: previous.check } : {})
    })
  }

  private async ensureProfile(workspace: Workspace): Promise<HostProfile> {
    return (await this.profile(workspace)) ?? this.detect(workspace)
  }

  launch(variantId: string, options: { newWorktree?: boolean } = {}): Promise<ActionResult> {
    return this.inTurn(async () => {
      const variant = (await this.repository.read()).variants.find((item) => item.id === variantId)
      if (!variant) {
        throw new LaunchError('Вариант не найден')
      }
      const workspace = await this.current()
      if (!workspace) {
        throw new LaunchError('Откройте проект')
      }
      if (!allowsHost(variant, workspace.hostId)) {
        throw new LaunchError(`Вариант не включён для хоста «${hostLabel(workspace.hostId)}»`)
      }
      let profile = await this.ensureProfile(workspace)
      let secret: string | null = null
      if (variant.token.kind === 'secret') {
        secret = (await this.orca.secrets.get(secretKey(variant.id))) ?? ''
        profile = profile.check ? profile : await this.runHostCheck(workspace, profile)
        this.assertSecretReaches(profile)
      }
      // Ошибка сборки должна остановить запуск до того, как что-либо откроется.
      buildLaunch(variant, profile, { secret })
      const terminalId = await this.start(variant, workspace, profile, secret, options.newWorktree === true)
      await this.repository.update((store) => ({ ...store, lastVariantId: variant.id }))
      if ((await this.orca.settings.get('focusAfterLaunch')) !== false) {
        await this.orca.host.call('terminal.focus', { terminalId }).catch(() => undefined)
      }
      this.orca.log(`launch ${variant.id}: started`)
      return done(`«${variant.name}» запущен`)
    })
  }

  private assertSecretReaches(profile: HostProfile): void {
    if (!profile.check?.env) {
      throw new LaunchError(
        `На хосте «${hostLabel(profile.hostId)}» ключ из секретов Orca до агента не доходит. Задайте ключ переменной на хосте`
      )
    }
  }

  /** Запускает и возвращает терминал варианта. */
  private async start(
    variant: Variant,
    workspace: Workspace,
    profile: HostProfile,
    secret: string | null,
    newWorktree: boolean
  ): Promise<string> {
    const via: LaunchVia = profile.via ?? defaultVia(workspace.hostId)
    let target = workspace.id
    if (via === 'hook') {
      const build = (base: string): BuiltLaunch => buildLaunch(variant, profile, { base, secret })
      const started = newWorktree
        ? await this.createWithHook(workspace, build)
        : await this.launchWithHook(workspace, build)
      if (started.claimed) {
        return started.terminalId
      }
      // Хук на этом хосте не сработал: дальше запускаем здесь обычным терминалом.
      await this.saveProfile(workspace, { ...profile, via: 'terminal' })
      target = started.workspaceId
      if (secret !== null) {
        this.assertSecretReaches({ ...profile, check: undefined })
      }
    } else if (newWorktree) {
      target = (await this.createWorktree(workspace, {})).workspaceId
    }
    const { command } = buildLaunch(variant, profile, { secret })
    try {
      const { terminalId } = await this.orca.host.call('terminal.create', {
        workspaceId: target,
        title: variant.name,
        command
      })
      return terminalId
    } catch (error) {
      throw new LaunchError(
        `Orca не дала плагину открыть терминал на этом хосте (${errorText(error)}). Вставьте команду в терминал проекта сами`,
        command
      )
    }
  }

  private launchWithHook(workspace: Workspace, build: Pending['build']) {
    return this.throughHook(
      {
        expiresAt: Date.now() + timing.pendingMs,
        matches: (event) => isSameWorkspace(event.workspaceId, workspace),
        build,
        claimed: false
      },
      async () => ({
        workspaceId: workspace.id,
        ...(await this.orca.host.call('agent.launch', { workspaceId: workspace.id, agent: 'claude' }))
      })
    )
  }

  private async createWithHook(workspace: Workspace, build: Pending['build']) {
    const known = await this.workspaces()
    return this.throughHook(
      {
        // Агент стартует после скрипта установки проекта, а тот может идти минуты. Чужие запуски
        // в это время отличает рабочее пространство: нового в списке ещё нет.
        expiresAt: Number.POSITIVE_INFINITY,
        matches: (event) =>
          event.workspaceId !== null &&
          !known.some((row) => isSameWorkspace(event.workspaceId, row)),
        build,
        claimed: false
      },
      () => this.createWorktree(workspace, { agent: 'claude' })
    )
  }

  private async createWorktree(
    workspace: Workspace,
    extra: { agent?: string }
  ): Promise<{ workspaceId: string; terminalId?: string }> {
    if (!workspace.projectId || workspace.kind !== 'worktree') {
      throw new LaunchError('Новый worktree можно создать только в Git-проекте')
    }
    return this.orca.host.call('workspace.create', {
      projectId: workspace.projectId,
      hostId: workspace.hostId,
      open: true,
      ...extra
    })
  }

  /**
   * Начинает запуск и следит, чтобы хук подменил именно его. Если хук не сработал, закрывает
   * терминал: там claude на подписке.
   */
  private async throughHook(
    pending: Pending,
    start: () => Promise<{ workspaceId: string; terminalId?: string }>
  ): Promise<{ claimed: boolean; workspaceId: string; terminalId: string }> {
    this.pending = pending
    let started: { workspaceId: string; terminalId?: string }
    try {
      started = await start()
    } catch (error) {
      throw pending.refusal ? new LaunchError(pending.refusal) : error
    } finally {
      this.pending = null
    }
    const terminalId = started.terminalId ?? ''
    const stolen =
      pending.claimed && !!pending.terminalId && !!terminalId && pending.terminalId !== terminalId
    if ((!pending.claimed || stolen) && terminalId) {
      await this.orca.host.call('terminal.close', { terminalId }).catch((error: unknown) => {
        throw new LaunchError(
          `Открылся обычный claude, и закрыть его не удалось (${errorText(error)}). Закройте этот терминал сами`
        )
      })
    }
    if (stolen) {
      throw new LaunchError(
        'Одновременно запускался другой claude, и вариант достался его терминалу. Закройте тот терминал и повторите запуск'
      )
    }
    return { claimed: pending.claimed, workspaceId: started.workspaceId, terminalId }
  }

  /** Срабатывает ли хук на этом хосте и доходит ли его env до процесса. */
  checkHost(): Promise<ActionResult> {
    return this.inTurn(async () => {
      const workspace = await this.current()
      if (!workspace) {
        throw new LaunchError('Откройте проект')
      }
      const stored = await this.profile(workspace)
      const profile = await this.runHostCheck(
        workspace,
        stored?.manual ? stored : await this.detect(workspace)
      )
      const { hook, env } = profile.check ?? { hook: false, env: false }
      return done(
        [
          `${hostLabel(profile.hostId)}: ${profile.dialect}, ${profile.home}.`,
          hook
            ? 'Хук запуска работает.'
            : 'Хук запуска здесь не срабатывает, варианты запускаются обычным терминалом.',
          env
            ? 'Ключи из секретов Orca доступны.'
            : 'Ключи из секретов Orca недоступны, нужна переменная на хосте.'
        ].join(' ')
      )
    })
  }

  private async runHostCheck(workspace: Workspace, profile: HostProfile): Promise<HostProfile> {
    let hook = false
    let env = false
    try {
      // Вместо claude терминал выполнит короткую печать двух переменных.
      const probe = await this.launchWithHook(workspace, () => ({
        command: dialects[profile.dialect].envProbe(),
        env: { AV_PROBE_ENV: '1' }
      }))
      hook = probe.claimed
      if (probe.claimed) {
        const { terminalId } = probe
        try {
          env =
            (await readTerminalUntil(this.orca, terminalId, parseEnvProbe, timing.probeMs)) === true
        } finally {
          await this.orca.host.call('terminal.close', { terminalId }).catch(() => undefined)
        }
      }
    } catch (error) {
      if (error instanceof LaunchError) {
        throw error
      }
      // Orca не запускает здесь агентов по просьбе плагина.
      this.orca.log(`host check: agent.launch failed: ${errorText(error)}`)
    }
    this.orca.log(`host check: hook=${hook} env=${env}`)
    return this.saveProfile(workspace, {
      ...profile,
      via: hook ? 'hook' : 'terminal',
      check: { hook, env, at: Date.now() }
    })
  }

  /** Спрашивает <baseUrl>/v1/models с хоста текущего проекта. */
  checkVariant(variant: Variant): Promise<ActionResult> {
    return this.inTurn(async () => {
      const workspace = await this.current()
      if (!workspace) {
        throw new LaunchError('Откройте проект')
      }
      const profile = await this.ensureProfile(workspace)
      const answer = await runInTerminal(
        this.orca,
        {
          workspaceId: workspace.id,
          title: 'Agent Variants: проверка endpoint',
          command: buildCheck(variant, profile),
          timeoutMs: timing.checkMs
        },
        parseCheck
      )
      return describeCheck(answer, variant, profile)
    })
  }

  /** Удаляет каталоги варианта; возвращает хосты, где это не удалось. */
  removeFiles(variantId: string): Promise<string[]> {
    return this.inTurn(async () => {
      const [{ hosts }, workspaces] = await Promise.all([this.repository.read(), this.workspaces()])
      const failed: string[] = []
      for (const [key, profile] of Object.entries(hosts)) {
        const workspace = workspaces.find((row) => profileKey(row.hostId, row.path) === key)
        const removed =
          workspace &&
          (await runInTerminal(
            this.orca,
            {
              workspaceId: workspace.id,
              title: 'Agent Variants: удаление каталога',
              command: buildRemoveDir(variantId, profile),
              timeoutMs: timing.checkMs
            },
            (lines) => (lines.join('').includes(DONE_MARK) ? true : null)
          ).catch(() => null))
        if (!removed) {
          failed.push(hostLabel(profile.hostId))
        }
      }
      return failed
    })
  }

  /** Запуски и служебные терминалы идут по одному: ждёт не больше одного `pending`. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work)
    this.queue = run.catch(() => undefined)
    return run
  }
}

export function failure(error: unknown): ActionResult {
  return {
    ok: false,
    message: errorText(error),
    ...(error instanceof LaunchError && error.command ? { command: error.command } : {})
  }
}

/** Дошла ли AV_PROBE_ENV; null, пока вывода ещё нет. */
export function parseEnvProbe(lines: readonly string[]): boolean | null {
  const match = /AVP1\|(1?)\|1?\|AVP2/.exec(lines.join(''))
  if (match) {
    return match[1] === '1'
  }
  const trimmed = lines.map((line) => line.trim())
  return trimmed.includes('AVP|END') ? trimmed.includes('AV_PROBE_ENV=1') : null
}

type CheckAnswer = { status: string; hasKey: boolean | null; override: boolean }

export function parseCheck(lines: readonly string[]): CheckAnswer | null {
  const text = lines.join('')
  const status = /AVC1\|(\d{3})\|AVC2/.exec(text)?.[1]
  const key = /AVK\|([01])\|AVK/.exec(text)?.[1]
  return status
    ? { status, hasKey: key === undefined ? null : key === '1', override: text.includes('AVO|1|AVO') }
    : null
}

function describeCheck(
  answer: CheckAnswer | null,
  variant: Variant,
  profile: HostProfile
): ActionResult {
  if (!answer) {
    return { ok: false, message: 'Проверка не ответила. Есть ли на хосте curl?' }
  }
  const { status, hasKey, override } = answer
  const name = variant.token.kind === 'ref' ? variant.token.name : ''
  // Секрет в проверочный терминал не передаём, а в cmd ключ нельзя отдать curl незаметно.
  const keySent = variant.token.kind === 'ref' && profile.dialect !== 'cmd' && hasKey === true
  const refused = status === '401' || status === '403'
  const parts: string[] = []
  if (status === '000') {
    parts.push('Endpoint не отвечает с этого хоста.')
  } else if (refused && keySent) {
    parts.push(`Endpoint отвечает, но ключ не принят (${status}).`)
  } else if (refused) {
    parts.push(`Endpoint отвечает (${status}), ключ в проверке не участвовал.`)
  } else if (status === '404') {
    parts.push('Endpoint отвечает, но списка моделей не даёт (404). У некоторых роутеров это нормально.')
  } else {
    parts.push(`Endpoint отвечает: ${status}.`)
  }
  if (hasKey === false) {
    parts.push(`Переменная ${name} на хосте не задана.`)
  }
  if (override) {
    parts.push(
      'В .claude/settings этого проекта есть ANTHROPIC_*: эти значения важнее настроек варианта.'
    )
  }
  const ok =
    status !== '000' && !status.startsWith('5') && hasKey !== false && !(refused && keySent)
  return { ok: ok && !override, message: parts.join(' ') }
}
