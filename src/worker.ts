// Воркер плагина: хук запуска, команды, статус-бар и ответы панели.
import type { OrcaWorkerApi } from 'orca/worker'
import { asVariant, errorText, hostProblem } from './command'
import { defaultVia, hostHome, hostLabel, profileKey } from './hosts'
import { failure, Launcher } from './launcher'
import type { ActionResult, HostOption, PanelState, SaveResult } from './protocol'
import { openRepository } from './repository'
import {
  ALL_HOSTS,
  allowsHost,
  FAVORITE_SLOTS,
  newVariantId,
  normalizeDraft,
  secretKey,
  validateDraft,
  type FavoriteSlot,
  type Store,
  type Variant,
  type VariantDraft
} from './store'

export default function activate(orca: OrcaWorkerApi): void {
  const repository = openRepository(orca)
  const launcher = new Launcher(orca, repository)

  orca.hooks.on('agent.launch.before', (event, next) => launcher.onAgentLaunch(event, next))

  const changed = (): void => {
    orca.panels.post('state.changed', null)
    void showFavorites()
  }
  const attempt = async (work: () => Promise<ActionResult>): Promise<ActionResult> => {
    try {
      return await work()
    } catch (error) {
      return failure(error)
    } finally {
      changed()
    }
  }
  const secretsAvailable = async (): Promise<boolean> =>
    (await orca.host.call('secrets.protection')).status === 'os-keyring'

  // ── Статус-бар и команды ────────────────────────────────────────────────────────────────

  async function showFavorites(): Promise<void> {
    try {
      const { variants } = await repository.read()
      const enabled = (await orca.settings.get('statusBarFavorites')) !== false
      for (const slot of FAVORITE_SLOTS) {
        const variant = enabled ? variants.find((item) => item.favorite === slot) : undefined
        await orca.host.call('statusBar.update', {
          id: `favorite-${slot}`,
          visible: variant !== undefined,
          ...(variant
            ? { text: variant.name, tooltip: `Запустить «${variant.name}» (${variant.model})` }
            : {})
        })
      }
    } catch (error) {
      orca.log(`status bar: ${errorText(error)}`)
    }
  }

  /** Команду запускают без панели, поэтому об ошибке говорит уведомление. */
  async function fromCommand(work: () => Promise<ActionResult>): Promise<string> {
    const result = await attempt(work)
    if (!result.ok) {
      await orca.host
        .call('notifications.show', { title: 'Agent Variants', body: result.message })
        .catch(() => undefined)
    }
    return result.message
  }

  orca.commands.register('launch', () =>
    fromCommand(async () => {
      const workspace = await launcher.current()
      if (!workspace) {
        return { ok: false, message: 'Откройте проект' }
      }
      const { variants } = await repository.read()
      const ready = variants.filter((variant) => allowsHost(variant, workspace.hostId))
      const [only] = ready
      return only && ready.length === 1
        ? launcher.launch(only.id)
        : {
            ok: true,
            message: ready.length
              ? `Выберите вариант в панели Agent Variants: ${ready.map((item) => item.name).join(', ')}`
              : 'Для этого хоста вариантов нет. Создайте вариант в панели Agent Variants'
          }
    })
  )
  orca.commands.register('relaunch-last', () =>
    fromCommand(async () => {
      const { lastVariantId } = await repository.read()
      return lastVariantId
        ? launcher.launch(lastVariantId)
        : { ok: false, message: 'Ещё не запускали ни одного варианта' }
    })
  )
  for (const slot of FAVORITE_SLOTS) {
    orca.commands.register(`favorite-${slot}`, () =>
      fromCommand(async () => {
        const variant = (await repository.read()).variants.find((item) => item.favorite === slot)
        return variant
          ? launcher.launch(variant.id)
          : { ok: false, message: `Избранное ${slot} не назначено` }
      })
    )
  }
  orca.commands.register('check-host', () => fromCommand(() => launcher.checkHost()))

  // ── Панель ──────────────────────────────────────────────────────────────────────────────

  async function hostOptions(store: Store, currentHost: string | null): Promise<HostOption[]> {
    const { projects } = await orca.host.call('project.list')
    const available = new Set(projects.map((project) => project.hostId ?? 'local'))
    if (currentHost) {
      available.add(currentHost)
    }
    const used = store.variants.flatMap((variant) => variant.hosts).filter((id) => id !== ALL_HOSTS)
    return [...new Set([...available, ...used])].map((id) => ({
      id,
      label: hostLabel(id),
      available: available.has(id)
    }))
  }

  const hasSecret = async (variant: Variant): Promise<boolean> =>
    variant.token.kind === 'secret' && (await orca.secrets.get(secretKey(variant.id))) !== null

  orca.panels.handle('state.get', async (): Promise<PanelState> => {
    const store = await repository.read()
    const workspace = await launcher.current()
    const profile = workspace
      ? (store.hosts[profileKey(workspace.hostId, workspace.path)] ?? null)
      : null
    return {
      context: workspace && {
        name: workspace.name,
        hostId: workspace.hostId,
        hostLabel: hostLabel(workspace.hostId),
        canCreateWorktree: workspace.kind === 'worktree' && workspace.projectId !== null,
        via: profile?.via ?? defaultVia(workspace.hostId),
        profile
      },
      variants: await Promise.all(
        store.variants.map(async (variant) => ({ ...variant, hasSecret: await hasSecret(variant) }))
      ),
      hosts: await hostOptions(store, workspace?.hostId ?? null),
      profiles: Object.values(store.hosts),
      secretsAvailable: await secretsAvailable(),
      warning: await repository.warning(),
      lastVariantId: store.lastVariantId ?? null
    }
  })

  const withoutSlot = (variants: Variant[], slot: FavoriteSlot | undefined, owner: string) =>
    variants.map((item) =>
      slot !== undefined && item.favorite === slot && item.id !== owner
        ? { ...item, favorite: undefined }
        : item
    )

  orca.panels.handle('variant.save', async ({ draft: input, secret }): Promise<SaveResult> => {
    const draft: VariantDraft = normalizeDraft(input)
    const store = await repository.read()
    const existing = store.variants.find((item) => item.id === draft.id)
    const errors = validateDraft(draft, {
      variants: store.variants,
      hasSecret: Boolean(secret) || (existing !== undefined && (await hasSecret(existing))),
      secretsAvailable: await secretsAvailable()
    })
    if (secret && /[\r\n]/.test(secret)) {
      errors.token = 'Ключ должен быть в одну строку'
    }
    const problem = Object.keys(errors).length ? null : hostProblem(draft, Object.values(store.hosts))
    if (problem) {
      errors.form = problem
    }
    if (Object.keys(errors).length) {
      return { ok: false, errors }
    }
    const variant: Variant = { ...draft, id: existing?.id ?? newVariantId() }
    if (variant.token.kind === 'secret' && secret) {
      await orca.secrets.set(secretKey(variant.id), secret)
    }
    await repository.update((current) => {
      const others = withoutSlot(current.variants, variant.favorite, variant.id)
      return {
        ...current,
        variants: others.some((item) => item.id === variant.id)
          ? others.map((item) => (item.id === variant.id ? variant : item))
          : [...others, variant]
      }
    })
    if (variant.token.kind !== 'secret') {
      await orca.secrets.delete(secretKey(variant.id))
    }
    changed()
    return { ok: true, id: variant.id }
  })

  orca.panels.handle('variant.duplicate', ({ id }) =>
    attempt(async () => {
      const store = await repository.read()
      const source = store.variants.find((item) => item.id === id)
      if (!source) {
        return { ok: false, message: 'Вариант не найден' }
      }
      const names = new Set(store.variants.map((item) => item.name.toLowerCase()))
      let name = `${source.name.slice(0, 48)} (копия)`
      for (let count = 2; names.has(name.toLowerCase()); count += 1) {
        name = `${source.name.slice(0, 48)} (копия ${count})`
      }
      const copy: Variant = { ...source, id: newVariantId(), name, favorite: undefined }
      const secret = await orca.secrets.get(secretKey(source.id))
      if (source.token.kind === 'secret' && secret !== null) {
        await orca.secrets.set(secretKey(copy.id), secret)
      }
      await repository.update((current) => ({ ...current, variants: [...current.variants, copy] }))
      return { ok: true, message: `Создан «${name}»` }
    })
  )

  orca.panels.handle('variant.delete', ({ id, removeFiles }) =>
    attempt(async () => {
      const failed = removeFiles ? await launcher.removeFiles(id) : []
      await orca.secrets.delete(secretKey(id))
      await repository.update((current) => ({
        ...current,
        variants: current.variants.filter((item) => item.id !== id),
        ...(current.lastVariantId === id ? { lastVariantId: undefined } : {})
      }))
      return failed.length
        ? {
            ok: false,
            message: `Вариант удалён, но его каталог остался на хостах: ${failed.join(', ')}. Папка .orca-variants/${id}`
          }
        : { ok: true, message: 'Вариант удалён' }
    })
  )

  orca.panels.handle('variant.launch', ({ id, newWorktree }) =>
    attempt(() => launcher.launch(id, { newWorktree }))
  )
  orca.panels.handle('variant.check', ({ draft }) =>
    attempt(() => launcher.checkVariant(asVariant(normalizeDraft(draft))))
  )
  orca.panels.handle('host.check', () => attempt(() => launcher.checkHost()))
  orca.panels.handle('host.detect', () =>
    attempt(async () => {
      const workspace = await launcher.current()
      if (!workspace) {
        return { ok: false, message: 'Откройте проект' }
      }
      const profile = await launcher.detect(workspace)
      return { ok: true, message: `Определено: ${profile.dialect}, ${profile.home}` }
    })
  )
  orca.panels.handle('host.setManual', ({ dialect, home }) =>
    attempt(async () => {
      const workspace = await launcher.current()
      const host = hostHome(dialect, home)
      if (!workspace || !host) {
        return {
          ok: false,
          message: workspace ? 'Домашняя папка не подходит к выбранному shell' : 'Откройте проект'
        }
      }
      const previous = await launcher.profile(workspace)
      await launcher.saveProfile(workspace, {
        ...host,
        hostId: workspace.hostId,
        detectedAt: Date.now(),
        manual: true,
        ...(previous?.via ? { via: previous.via } : {}),
        ...(previous?.check ? { check: previous.check } : {})
      })
      return { ok: true, message: 'Профиль хоста сохранён' }
    })
  )
  orca.panels.handle('warning.dismiss', async () => {
    await repository.dismissWarning()
    changed()
    return null
  })

  orca.settings.onDidChange(() => void showFavorites())
  void showFavorites()
}
