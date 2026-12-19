// Панель вместе с настоящим воркером.
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import { deepseek, glm, hostResults, posixHost, storeOf } from './fixtures'
import * as panel from './panel'
import { parseStore } from './store'
import * as main from './worker'

const NAMES = ['state.get', 'variant.save', 'variant.duplicate', 'variant.delete', 'variant.launch', 'variant.check', 'host.detect', 'host.check', 'host.setManual', 'warning.dismiss'] as const

async function open(store = storeOf([deepseek, glm], { local: posixHost }), hostId = 'local', results = {}) {
  const host = mockHost({ storage: { store: store as never }, results: { ...hostResults(hostId), ...results } })
  const worker = await mountWorker(main, { host })
  const requests = Object.fromEntries(
    NAMES.map((name) => [name, (input: never) => worker.request(name, input)])
  )
  const view = await mount(panel, {
    host: mockHost({ results: hostResults(hostId), requests })
  })
  return { host, worker, view }
}

test('показывает варианты и приглушает чужие для хоста', async () => {
  const { view } = await open()
  assert.ok(view.find({ text: 'deepseek-chat · 127.0.0.1:4000' }))
  assert.ok(view.find({ text: 'glm-5 · router.example' }))
  assert.ok(view.find({ text: 'Не для этого хоста' }))
  const buttons = view.findAll({ role: 'button', text: 'Запустить' })
  assert.deepEqual(buttons.map((button) => button.disabled), [false, true])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('создаёт вариант: сначала ошибки, потом сохранение', async () => {
  const { view, host } = await open(storeOf([], { local: posixHost }))
  await view.press({ text: 'Новый вариант' })
  await view.press({ text: 'Сохранить' })
  assert.ok(view.find({ text: /Введите название/ }))
  await view.type({ type: 'Input', label: 'Название' }, 'Моя модель')
  await view.type({ type: 'Input', label: 'URL endpoint' }, 'http://127.0.0.1:4000')
  await view.type({ type: 'Input', label: 'Модель' }, 'deepseek-chat')
  await view.type({ type: 'Input', label: 'Имя переменной' }, '$DEEPSEEK_KEY')
  await view.toggle({ label: 'Команда для текущего хоста' })
  assert.match(String(view.find({ type: 'CodeView' })?.props.code), /ANTHROPIC_AUTH_TOKEN="\$DEEPSEEK_KEY" claude$/)
  await view.press({ text: 'Сохранить' })
  const [saved] = parseStore(host.data().storage.store).store.variants
  assert.equal(saved?.name, 'Моя модель')
  assert.deepEqual(saved?.hosts, ['local'])
  assert.equal(saved?.loadEnvFile, true)
  assert.ok(view.find({ text: 'Моя модель' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  await view.unmount()
})

test('сохранённый секрет в форму не возвращается', async () => {
  const { view, host } = await open(storeOf([], { local: posixHost }))
  await view.press({ text: 'Новый вариант' })
  await view.type({ type: 'Input', label: 'Название' }, 'S')
  await view.type({ type: 'Input', label: 'URL endpoint' }, 'http://h:1')
  await view.type({ type: 'Input', label: 'Модель' }, 'm')
  await view.select({ type: 'RadioGroup' }, 'secret')
  await view.type({ type: 'Input', label: 'Ключ endpoint' }, 'sk-panel-secret')
  await view.press({ text: 'Сохранить' })
  assert.deepEqual(Object.values(host.data().secrets), ['sk-panel-secret'])
  await view.press({ label: 'Изменить «S»' })
  assert.equal(view.valueOf({ type: 'Input', label: 'Ключ endpoint' }), '')
  assert.ok(!JSON.stringify(view.tree()).includes('sk-panel-secret'))
  await view.unmount()
})

test('удаление просит подтверждения', async () => {
  const { view, host } = await open()
  const count = () => parseStore(host.data().storage.store).store.variants.length
  await view.press({ label: 'Удалить «Claude DeepSeek»' })
  assert.equal(count(), 2)
  await view.press({ text: 'Удалить' })
  assert.equal(count(), 1)
  await view.unmount()
})

test('показывает команду, если Orca не дала открыть терминал', async () => {
  const { view } = await open(
    storeOf([deepseek], { 'runtime:x': { ...posixHost, hostId: 'runtime:x' } }),
    'runtime:x',
    { 'terminal.create': () => { throw new Error('no workspace has this id') } }
  )
  await view.press({ role: 'button', text: 'Запустить' })
  assert.match(String(view.find({ type: 'CodeView' })?.props.code), /deepseek-chat/)
  await view.unmount()
})

test('задаёт профиль хоста вручную', async () => {
  const { view, host } = await open(storeOf([deepseek]))
  await view.toggle({ label: 'Настройки хоста' })
  await view.select({ label: 'Shell терминалов' }, 'powershell')
  await view.type({ label: 'Домашняя папка' }, 'C:\\Users\\u')
  await view.press({ text: 'Задать вручную' })
  const profile = parseStore(host.data().storage.store).store.hosts.local
  assert.deepEqual([profile?.dialect, profile?.sep, profile?.manual], ['powershell', '\\', true])
  await view.unmount()
})
