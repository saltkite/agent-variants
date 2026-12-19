import { assert, test } from 'orca/testing'
import { buildCheck, buildLaunch, buildRemoveDir, configDir, hostProblem, SECRET_ENV, variantEnv } from './command'
import { cmdHost, deepseek, glm, posixHost, powershellHost } from './fixtures'

test('все модели Claude Code указывают на роутер, чужие входы погашены', () => {
  const env = Object.fromEntries(variantEnv({ ...deepseek, smallModel: 'small' }, posixHost))
  for (const alias of ['OPUS', 'SONNET', 'FABLE']) {
    assert.equal(env[`ANTHROPIC_DEFAULT_${alias}_MODEL`], 'deepseek-chat')
  }
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'small')
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, 'deepseek-chat')
  for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    assert.equal(env[name], '')
  }
})

test('каталог собирается из home и разделителя хоста, ~/.claude запрещён', () => {
  assert.equal(configDir(deepseek, posixHost), '/home/u/.orca-variants/v_deepseek1/claude')
  assert.equal(configDir(deepseek, powershellHost), 'C:\\Users\\u\\.orca-variants\\v_deepseek1\\claude')
  assert.throws(() => configDir({ ...deepseek, configDirOverride: '/home/u/.claude/' }, posixHost))
  assert.throws(() => configDir({ ...deepseek, configDirOverride: 'c:/users/U/.claude' }, powershellHost))
})

test('команда Orca с её аргументами сохраняется на каждом диалекте', () => {
  const variant = { ...deepseek, extraArgs: ['--mine'] }
  for (const host of [posixHost, powershellHost, cmdHost]) {
    assert.ok(buildLaunch(variant, host, { base: 'claude --orca 1' }).command.includes('claude --orca 1 --mine'))
  }
  const own = { ...variant, binary: '/opt/my claude' }
  assert.ok(buildLaunch(own, posixHost, { base: 'claude --orca 1' }).command.endsWith(`'/opt/my claude' --orca 1 --mine`))
  assert.ok(buildLaunch(own, powershellHost, { base: "& 'C:\\x\\claude.cmd' --orca" }).command.endsWith(`& '/opt/my claude' --orca --mine`))
})

test('секрет есть только в env, без него сборка не проходит', () => {
  for (const host of [posixHost, powershellHost, cmdHost]) {
    const built = buildLaunch(glm, host, { secret: 'top-secret' })
    assert.deepEqual(built.env, { [SECRET_ENV]: 'top-secret' })
    assert.ok(!built.command.includes('top-secret'))
    assert.throws(() => buildLaunch(glm, host, { secret: '' }))
  }
  assert.deepEqual(buildLaunch(deepseek, posixHost).env, {})
})

test('.env читается только для ключа-ссылки', () => {
  assert.ok(buildLaunch({ ...deepseek, loadEnvFile: true }, posixHost).command.includes('/home/u/.orca-variants/.env'))
  assert.ok(!buildLaunch({ ...glm, loadEnvFile: true }, posixHost).command.includes('/.env'))
  assert.ok(buildCheck({ ...deepseek, loadEnvFile: true }, posixHost).includes('/.env'))
})

test('удаление возможно только для каталога варианта', () => {
  assert.match(buildRemoveDir('v_deepseek1', posixHost), /^rm -rf '\/home\/u\/\.orca-variants\/v_deepseek1';/)
  for (const id of ['', '..', 'v_../../x', '/']) {
    assert.throws(() => buildRemoveDir(id, posixHost))
  }
})

test('форма узнаёт о хосте, где значение не передать', () => {
  const variant = { ...deepseek, baseUrl: 'http://h/a%20b' }
  assert.equal(hostProblem(variant, [posixHost, powershellHost]), null)
  assert.match(hostProblem(variant, [posixHost, cmdHost]) ?? '', /cmd/)
  assert.equal(hostProblem({ ...variant, hosts: ['ssh:x'] }, [cmdHost]), null)
})
