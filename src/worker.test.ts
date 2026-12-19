// Воркер целиком на подставной Orca: она открывает терминалы и вызывает хук, как настоящая.
import { assert, hostError, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import type { HookContinue, HookHandler, OrcaWorkerApi, PluginHooks } from 'orca/worker'
import { cmdHost, deepseek, glm, hostResults, posixHost, storeOf, workspaceRow } from './fixtures'
import { timing } from './hosts'
import { parseStore, type HostProfile, type Variant } from './store'
import * as main from './worker'

Object.assign(timing, { pollMs: 1, probeMs: 40, checkMs: 40 })

type Launch = { command: string; env: Record<string, string> }
type LaunchEvent = PluginHooks['agent.launch.before']['event']
type Decision = { kind: 'continue'; event: LaunchEvent } | { kind: 'deny'; reason: string }
type Fire = (event: LaunchEvent) => Promise<Decision>
type Options = {
  hostId?: string
  variants?: Variant[]
  profile?: HostProfile | null
  secrets?: Record<string, string>
  /** Вызывает ли Orca хук при agent.launch. */
  hook?: boolean
  /** Доходит ли env хука до процесса. */
  envArrives?: boolean
  results?: Record<string, unknown>
  /** Выполняется между запросом запуска и хуком. */
  beforeHook?: (fire: Fire) => Promise<void>
  store?: unknown
}

async function start(options: Options = {}) {
  const hostId = options.hostId ?? 'local'
  const profile = options.profile === undefined ? { ...posixHost, hostId } : options.profile
  const agents: Launch[] = []
  const screens: Record<string, string[]> = {}
  let count = 0
  let worker: TestWorker
  // Вызывает хук посреди agent.launch. `worker.hooks.fire` для этого не годится: он ждёт, пока
  // воркер освободится, а тот ждёт ответа agent.launch.
  let onLaunch: HookHandler<'agent.launch.before'> | undefined
  const fire: Fire = async (event) => {
    let passed = event
    const result = await onLaunch?.(event, (changed) => {
      passed = changed ?? event
      return {} as HookContinue
    })
    if (result && 'deny' in result) {
      return { kind: 'deny', reason: result.deny }
    }
    // Правила Orca: нарушение любого отбросило бы изменение целиком.
    const names = Object.keys(passed.env)
    assert.ok(names.length <= 64 && names.every((name) => /^[A-Za-z_]\w*$/.test(name) && !/^ORCA_/i.test(name)))
    return { kind: 'continue', event: result ? passed : event }
  }
  const fireHook = async (terminalId: string, workspaceId: string): Promise<Launch> => {
    const event = { agent: 'claude', workspaceId, workspaceKind: 'worktree' as const, terminalId, command: 'claude', env: {} }
    const decision = options.hook === false ? { kind: 'continue' as const, event } : await fire(event)
    if (decision.kind === 'deny') {
      throw hostError('action_failed', 'Orca could not complete this action')
    }
    return decision.event
  }
  const launchAgent = async (workspaceId: string) => {
    const terminalId = `agent-${(count += 1)}`
    await options.beforeHook?.(fire)
    const launched = await fireHook(terminalId, workspaceId)
    agents.push({ command: launched.command, env: launched.env })
    screens[terminalId] = [`AVP1|${options.envArrives === false ? '' : (launched.env.AV_PROBE_ENV ?? '')}|1|AVP2`]
    return { terminalId }
  }
  const host = mockHost({
    storage: {
      store: (options.store ?? storeOf(options.variants ?? [deepseek], profile ? { [hostId]: profile } : {})) as never
    },
    secrets: options.secrets ?? {},
    results: {
      ...hostResults(hostId),
      'terminal.create': ({ command }: { command: string }) => {
        const terminalId = `term-${(count += 1)}`
        screens[terminalId] = command.startsWith('echo "AV1')
          ? [`$ ${command}`, 'AV1|bash|/home/u|%USERPROFILE%||AV2']
          : command.startsWith('rm -rf')
            ? ['AVR|done|AVR']
            : ['AVK|1|AVK', 'AVO|0|AVO', 'AVC1|200|AVC2']
        return { terminalId }
      },
      'terminal.read': ({ terminalId }: { terminalId: string }) => ({ lines: screens[terminalId] ?? [], truncated: false }),
      'agent.launch': () => launchAgent('repo-1::/home/u/demo'),
      'workspace.create': async ({ agent }: { agent?: string }) => ({
        workspaceId: 'identity:wt2:host:new',
        ...(agent ? await launchAgent('repo-1::/home/u/demo-new') : {})
      }),
      ...options.results
    }
  })
  worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        main.default({
          ...orca,
          hooks: {
            on: (hook, handler) => {
              onLaunch = handler as unknown as HookHandler<'agent.launch.before'>
              return orca.hooks.on(hook, handler)
            }
          }
        })
    },
    { host }
  )
  const commands = () => host.callsOf('terminal.create').map((call) => (call as { command: string }).command)
  const launch = (id = (options.variants ?? [deepseek])[0]!.id, newWorktree = false) =>
    worker.request('variant.launch', { id, newWorktree })
  const stored = () => parseStore(host.data().storage.store).store
  return { host, worker, agents, commands, launch, stored, fire }
}

const standard = {
  agent: 'claude',
  workspaceId: 'repo-1::/home/u/demo',
  workspaceKind: 'worktree' as const,
  terminalId: 'mine',
  command: 'claude --resume',
  env: {}
}

test('хук подменяет запуск плагина и не трогает штатные', async () => {
  const { worker, launch, agents, host, stored } = await start()
  assert.deepEqual(await worker.hooks.fire('agent.launch.before', standard), { kind: 'continue', event: standard })
  assert.equal((await launch()).ok, true)
  assert.match(agents[0]!.command, /ANTHROPIC_BASE_URL='http:\/\/127\.0\.0\.1:4000'.*ANTHROPIC_AUTH_TOKEN="\$DEEPSEEK_KEY" claude$/)
  assert.deepEqual(agents[0]!.env, {})
  assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'agent-1' }])
  assert.equal(stored().lastVariantId, deepseek.id)
  assert.deepEqual(await worker.hooks.fire('agent.launch.before', standard), { kind: 'continue', event: standard })
  assert.deepEqual(worker.refusals, [])
})

test('пока вариант запускается, чужие агенты и проекты проходят без изменений', async () => {
  const seen: unknown[] = []
  const { launch, agents } = await start({
    beforeHook: async (fire) => {
      for (const event of [
        { ...standard, agent: 'codex', command: 'codex' },
        { ...standard, workspaceId: 'repo-2::/home/u/other' },
        { ...standard, workspaceId: null, workspaceKind: null }
      ]) {
        const decision = await fire(event)
        seen.push(decision.kind === 'continue' && decision.event.command === event.command)
      }
    }
  })
  assert.equal((await launch()).ok, true)
  assert.deepEqual(seen, [true, true, true])
  assert.match(agents[0]!.command, /deepseek-chat/)
})

test('чужой claude перехватил запуск: терминал с подпиской закрывается', async () => {
  const { launch, host } = await start({
    beforeHook: async (fire) => void (await fire(standard))
  })
  const result = await launch()
  assert.equal(result.ok, false)
  assert.match(result.message, /Одновременно/)
  assert.deepEqual(host.callsOf('terminal.close'), [{ terminalId: 'agent-1' }])
})

test('хук не сработал: claude закрыт, вариант идёт терминалом и это запоминается', async () => {
  const { launch, host, commands, stored } = await start({ hook: false })
  assert.equal((await launch()).ok, true)
  assert.deepEqual(host.callsOf('terminal.close'), [{ terminalId: 'agent-1' }])
  assert.match(commands()[0]!, /deepseek-chat/)
  assert.equal(stored().hosts.local?.via, 'terminal')
  assert.equal((await launch()).ok, true)
  assert.equal(host.callsOf('agent.launch').length, 1)
})

test('не удалось закрыть обычный claude: об этом сказано, вариант не запускается', async () => {
  const { launch, commands } = await start({
    hook: false,
    results: { 'terminal.close': () => { throw hostError('action_failed', 'no') } }
  })
  const result = await launch()
  assert.equal(result.ok, false)
  assert.match(result.message, /обычный claude/)
  assert.deepEqual(commands(), [])
})

test('на сервере Orca обычный claude не запускается ни на миг', async () => {
  const { launch, host, commands } = await start({ hostId: 'runtime:dev-server' })
  assert.equal((await launch()).ok, true)
  assert.equal(host.callsOf('agent.launch').length, 0)
  assert.match(commands()[0]!, /deepseek-chat/)
})

test('Orca не даёт открыть терминал: панель получает команду для вставки', async () => {
  const { launch } = await start({
    hostId: 'runtime:dev-server',
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.readContext': { workspaceId: 'identity:wt2:runtime%3Adev-server:x', branch: 'main', displayName: 'demo', terminals: [] },
      'terminal.create': () => { throw hostError('action_failed', 'no workspace has this id') }
    }
  })
  const result = await launch()
  assert.equal(result.ok, false)
  assert.match(result.command ?? '', /deepseek-chat/)
})

test('первый запуск определяет хост и закрывает служебный терминал', async () => {
  const { launch, host, stored } = await start({ profile: null })
  assert.equal((await launch()).ok, true)
  assert.deepEqual(host.callsOf('terminal.close'), [{ terminalId: 'term-1' }])
  const profile = stored().hosts.local
  assert.deepEqual([profile?.dialect, profile?.home, profile?.sep], ['posix', '/home/u', '/'])
})

test('shell не определился: запуска нет, служебный терминал закрыт', async () => {
  const { launch, host } = await start({ profile: null, results: { 'terminal.read': { lines: ['fish: error'], truncated: false } } })
  const result = await launch()
  assert.equal(result.ok, false)
  assert.match(result.message, /вручную/)
  assert.equal(host.callsOf('agent.launch').length, 0)
  assert.equal(host.callsOf('terminal.close').length, 1)
})

test('вариант другого хоста и закрытый проект: отказ без запуска', async () => {
  const other = await start({ variants: [{ ...deepseek, hosts: ['ssh:dev-server'] }] })
  assert.match((await other.launch()).message, /не включён/)
  const closed = await start({ results: { 'workspace.readContext': null } })
  assert.match((await closed.launch()).message, /Откройте проект/)
  for (const { host } of [other, closed]) {
    assert.equal(host.callsOf('agent.launch').length + host.callsOf('terminal.create').length, 0)
  }
})

test('хук отказывает, если вариант не собрать', async () => {
  const launched = await start({
    profile: cmdHost,
    results: {}
  })
  // Orca дала составную команду, которую cmd с переменными варианта не выполнит.
  let decision: unknown
  launched.host.respond('agent.launch', async () => {
    decision = await launched.fire({ ...standard, command: 'cd x && claude' })
    throw hostError('action_failed', 'Orca could not complete this action')
  })
  const result = await launched.launch()
  assert.equal((decision as { kind: string }).kind, 'deny')
  assert.match(result.message, /cmd/)
})

const SECRET = 'sk-top-secret'
const secretVariant: Variant = { ...glm, hosts: ['*'] }
const withSecret = { variants: [secretVariant], secrets: { [`token:${glm.id}`]: SECRET } }

test('секрет идёт только через env хука и нигде не остаётся', async () => {
  const { launch, agents, host, worker, stored } = await start(withSecret)
  assert.equal((await launch()).ok, true)
  // Первый запуск — проверка хоста, второй — сам вариант.
  assert.deepEqual(agents[0]!.env, { AV_PROBE_ENV: '1' })
  assert.deepEqual(agents[1]!.env, { AGENT_VARIANTS_TOKEN: SECRET })
  assert.deepEqual(stored().hosts.local?.check?.env, true)
  const state = await worker.request('state.get')
  const visible = JSON.stringify([agents[1]!.command, host.data().storage, worker.logs, worker.posts, state, host.callsOf('notifications.show')])
  assert.ok(!visible.includes(SECRET))
  assert.equal(state.variants[0]?.hasSecret, true)
})

test('секрет не запускается там, где env не доходит', async () => {
  for (const options of [{ hook: false }, { envArrives: false }]) {
    const { launch, commands, agents } = await start({ ...withSecret, ...options })
    const result = await launch()
    assert.equal(result.ok, false)
    assert.match(result.message, /переменной на хосте/)
    assert.deepEqual(commands(), [])
    assert.ok(!JSON.stringify(agents).includes(SECRET))
  }
})

test('новый worktree: хук ждёт агента именно там', async () => {
  const seen: string[] = []
  const { launch, agents, host } = await start({
    beforeHook: async (fire) => {
      const decision = await fire(standard)
      seen.push(decision.kind === 'continue' ? decision.event.command : 'deny')
    }
  })
  assert.equal((await launch(deepseek.id, true)).ok, true)
  assert.deepEqual(seen, ['claude --resume'])
  assert.match(agents[0]!.command, /deepseek-chat/)
  assert.deepEqual(host.callsOf('workspace.create'), [{ projectId: 'repo-1', hostId: 'local', open: true, agent: 'claude' }])
})

test('новый worktree без хука: агент стартует терминалом в новом пространстве', async () => {
  const { launch, host } = await start({ hostId: 'runtime:x' })
  assert.equal((await launch(deepseek.id, true)).ok, true)
  assert.deepEqual(host.callsOf('workspace.create'), [{ projectId: 'repo-1', hostId: 'runtime:x', open: true }])
  assert.equal((host.callsOf('terminal.create')[0] as { workspaceId: string }).workspaceId, 'identity:wt2:host:new')
})

test('два запуска подряд не путают варианты', async () => {
  const second = { ...deepseek, id: 'v_second001', name: 'Second', model: 'second-model' }
  const { worker, agents } = await start({ variants: [deepseek, second] })
  const results = await Promise.all(
    [deepseek.id, second.id].map((id) => worker.request('variant.launch', { id, newWorktree: false }))
  )
  assert.deepEqual(results.map((result) => result.ok), [true, true])
  assert.match(agents[0]!.command, /deepseek-chat/)
  assert.match(agents[1]!.command, /second-model/)
})

test('проверка хоста отличает рабочий хук от неработающего', async () => {
  const good = await start()
  assert.match((await good.worker.request('host.check')).message, /Хук запуска работает/)
  assert.equal(good.stored().hosts.local?.via, 'hook')
  const bad = await start({ hook: false })
  assert.match((await bad.worker.request('host.check')).message, /не срабатывает/)
  assert.equal(bad.stored().hosts.local?.via, 'terminal')
  for (const { host } of [good, bad]) {
    assert.ok(host.callsOf('terminal.close').some((call) => (call as { terminalId: string }).terminalId.startsWith('agent-')))
  }
})

test('проверка endpoint говорит итог и закрывает терминал', async () => {
  const { worker, host } = await start()
  assert.deepEqual(await worker.request('variant.check', { draft: deepseek }), { ok: true, message: 'Endpoint отвечает: 200.' })
  assert.equal(host.callsOf('terminal.close').length, 1)
})

test('сохранение: проверка, секрет, место в избранном', async () => {
  const { worker, host, stored } = await start({ variants: [{ ...deepseek, favorite: 1 }] })
  const { id: _id, ...draft } = { ...glm, hosts: ['*'] }
  const refused = await worker.request('variant.save', { draft })
  assert.deepEqual(refused, { ok: false, errors: { token: 'Введите ключ' } })
  const saved = await worker.request('variant.save', { draft, secret: SECRET })
  assert.ok(saved.ok)
  assert.deepEqual(host.data().secrets, { [`token:${saved.ok && saved.id}`]: SECRET })
  assert.deepEqual(stored().variants.map((item) => item.favorite), [undefined, 1])
  // Переход на переменную хоста удаляет секрет.
  const changed = await worker.request('variant.save', { draft: { ...draft, id: saved.ok ? saved.id : '', token: { kind: 'ref', name: 'GLM_KEY' } } })
  assert.ok(changed.ok)
  assert.deepEqual(host.data().secrets, {})
})

test('дублирование и удаление вместе с секретом и каталогом', async () => {
  const { worker, host, commands, stored } = await start(withSecret)
  assert.equal((await worker.request('variant.duplicate', { id: glm.id })).ok, true)
  assert.deepEqual(stored().variants.map((item) => item.name), ['Claude GLM', 'Claude GLM (копия)'])
  assert.equal(Object.keys(host.data().secrets).length, 2)
  assert.equal((await worker.request('variant.delete', { id: glm.id, removeFiles: true })).ok, true)
  assert.ok(commands()[0]!.startsWith(`rm -rf '/home/u/.orca-variants/${glm.id}'`))
  assert.equal(stored().variants.length, 1)
  assert.ok(!(`token:${glm.id}` in host.data().secrets))
})

test('удаление без галочки каталоги не трогает, о неудаче говорит', async () => {
  const plain = await start()
  await plain.worker.request('variant.delete', { id: deepseek.id, removeFiles: false })
  assert.deepEqual(plain.commands(), [])
  const away = await start({ results: { 'workspace.list': { workspaces: [workspaceRow('ssh:other')], truncated: false } } })
  const result = await away.worker.request('variant.delete', { id: deepseek.id, removeFiles: true })
  assert.equal(result.ok, false)
  assert.match(result.message, /остался/)
})

test('повреждённое хранилище копируется до перезаписи', async () => {
  const damaged = { version: 7, variants: [deepseek] }
  const { worker, host } = await start({ store: damaged })
  assert.ok((await worker.request('state.get')).warning)
  const copies = Object.entries(host.data().storage).filter(([key]) => key.startsWith('store.backup.'))
  assert.deepEqual(copies.map(([, value]) => value), [damaged])
  await worker.request('warning.dismiss')
  assert.equal((await worker.request('state.get')).warning, null)
})

test('команды: последний, избранное, ошибка уведомлением', async () => {
  const { worker, host, agents } = await start({ variants: [{ ...deepseek, favorite: 2 }] })
  await worker.command('relaunch-last')
  assert.equal(host.callsOf('notifications.show').length, 1)
  await worker.command('favorite-2')
  await worker.command('relaunch-last')
  await worker.command('launch')
  assert.equal(agents.length, 3)
  const shown = host.callsOf('statusBar.update').slice(0, 5) as { id: string; visible: boolean }[]
  assert.deepEqual(shown.map((item) => item.visible), [false, true, false, false, false])
})
