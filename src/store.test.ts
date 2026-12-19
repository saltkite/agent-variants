import { assert, test } from 'orca/testing'
import { deepseek, glm, posixHost, storeOf } from './fixtures'
import {
  formatArgsText,
  normalizeDraft,
  parseArgsText,
  parseEnvText,
  parseStore,
  validateDraft,
  type VariantDraft
} from './store'

const context = { variants: [deepseek, glm], hasSecret: false, secretsAvailable: true }
const errorsOf = (over: Partial<VariantDraft>, extra = {}) =>
  validateDraft(normalizeDraft({ ...deepseek, ...over }), { ...context, ...extra })

test('верный вариант проходит, $ИМЯ и слэш на конце нормализуются', () => {
  assert.deepEqual(errorsOf({}), {})
  const draft = normalizeDraft({
    ...deepseek,
    baseUrl: ' http://h:1/ ',
    token: { kind: 'ref', name: '$KEY' },
    hosts: ['local', '*']
  })
  assert.equal(draft.baseUrl, 'http://h:1')
  assert.deepEqual(draft.token, { kind: 'ref', name: 'KEY' })
  assert.deepEqual(draft.hosts, ['*'])
})

test('называет поле с ошибкой', () => {
  const cases: [Partial<VariantDraft>, string][] = [
    [{ name: ' ' }, 'name'],
    [{ name: 'claude glm' }, 'name'],
    [{ hosts: [] }, 'hosts'],
    [{ baseUrl: '127.0.0.1:4000' }, 'baseUrl'],
    [{ baseUrl: 'ftp://h' }, 'baseUrl'],
    [{ baseUrl: 'http://h/v1/' }, 'baseUrl'],
    [{ baseUrl: 'http://user:pass@h' }, 'baseUrl'],
    [{ model: '' }, 'model'],
    [{ model: 'a\nb' }, 'model'],
    [{ token: { kind: 'ref', name: 'sk-real-key' } }, 'token'],
    [{ token: { kind: 'secret' } }, 'token'],
    [{ extraEnv: { anthropic_base_url: 'x' } }, 'extraEnv'],
    [{ extraEnv: { ORCA_X: '1' } }, 'extraEnv'],
    [{ extraEnv: { 'A-B': '1' } }, 'extraEnv'],
    [{ configDirOverride: 'relative/dir' }, 'configDirOverride']
  ]
  for (const [over, field] of cases) {
    assert.deepEqual(Object.keys(errorsOf(over)), [field], JSON.stringify(over))
  }
})

test('в ошибке ключа не повторяет вставленное значение', () => {
  assert.ok(!errorsOf({ token: { kind: 'ref', name: 'sk-real-key' } }).token?.includes('sk-real'))
})

test('без хранилища ключей ОС секрет недоступен', () => {
  const found = errorsOf({ token: { kind: 'secret' } }, { hasSecret: true, secretsAvailable: false })
  assert.ok(found.token)
})

test('разбор хранилища сохраняет целое и сообщает о потерянном', () => {
  const good = storeOf([deepseek], { local: posixHost })
  assert.deepEqual(parseStore(good), { store: good, problem: null })
  assert.equal(parseStore(null).problem, null)
  assert.ok(parseStore({ version: 2 }).problem)
  assert.ok(parseStore('text').problem)
  const partly = parseStore({ ...good, variants: [deepseek, { id: 'x' }] })
  assert.deepEqual(partly.store.variants, [deepseek])
  assert.ok(partly.problem)
})

test('аргументы и переменные переживают показ в форме', () => {
  for (const args of [['--a', 'b c', ''], ["it's", 'say "hi"'], [`both ' and "`]]) {
    assert.deepEqual(parseArgsText(formatArgsText(args)), { args, error: null })
  }
  assert.ok(parseArgsText('"open').error)
  assert.deepEqual(parseEnvText('# c\nA=1=2\n\n B = x '), { env: { A: '1=2', B: 'x' }, error: null })
  assert.ok(parseEnvText('CLAUDE_CONFIG_DIR=/x').error)
  assert.ok(parseEnvText('no equals').error)
})
