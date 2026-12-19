import { assert, test } from 'orca/testing'
import { HOST_PROBE } from './dialects'
import { defaultVia, hostFromWorkspaceId, hostHome, hostLabel, parseHostProbe, profileKey } from './hosts'
import { isSameWorkspace, parseCheck, parseEnvProbe } from './launcher'

const ps = 'System.Management.Automation.PSVersionHashTable'

test('проба: диалект и home по выводу каждого shell', () => {
  const cases: [string[], unknown][] = [
    [[`$ ${HOST_PROBE}`, 'AV1|-bash|/home/u|%USERPROFILE%||AV2', '$'], { dialect: 'posix', home: '/home/u', sep: '/' }],
    [['AV1|/usr/bin/bash|/c/Users/u|%USERPROFILE%||AV2'], { dialect: 'posix', home: '/c/Users/u', sep: '/' }],
    [[`AV1||C:\\Users\\u|%USERPROFILE%|${ps}|AV2`], { dialect: 'powershell', home: 'C:\\Users\\u', sep: '\\' }],
    [[`AV1||/Users/u|%USERPROFILE%|${ps}|AV2`], { dialect: 'powershell', home: '/Users/u', sep: '/' }],
    [['"AV1|$0|$HOME|C:\\Users\\u|$PSVersionTable|AV2"'], { dialect: 'cmd', home: 'C:\\Users\\u', sep: '\\' }]
  ]
  for (const [lines, expected] of cases) {
    assert.deepEqual(parseHostProbe(lines), expected)
  }
})

test('проба: узкий терминал разбил строку', () => {
  assert.deepEqual(
    parseHostProbe(['AV1||C:\\Users\\u|%USERPROFILE%|System.Management.Auto', 'mation.PSVersionHashTable|AV2']),
    { dialect: 'powershell', home: 'C:\\Users\\u', sep: '\\' }
  )
})

test('проба: эхо команды, обрыв и мусор не считаются ответом', () => {
  for (const lines of [
    [`PS C:\\> ${HOST_PROBE}`],
    [HOST_PROBE.replace('echo ', '')],
    ['AV1|bash|/home/u'],
    ['AV1|bash|relative|%USERPROFILE%||AV2'],
    []
  ]) {
    assert.equal(parseHostProbe(lines), null)
  }
})

test('пробы env и endpoint: ответ отличается от эха', () => {
  assert.equal(parseEnvProbe([`echo "AVP1|$AV_PROBE_ENV|$AV_PROBE_CMD|AVP2"`]), null)
  assert.equal(parseEnvProbe(['AVP1|1|1|AVP2']), true)
  assert.equal(parseEnvProbe(['AVP1||1|AVP2']), false)
  assert.equal(parseEnvProbe(['AV_PROBE_CMD=1', 'AV_PROBE_ENV=1']), null)
  assert.equal(parseEnvProbe(['AV_PROBE_CMD=1', 'AV_PROBE_ENV=1', 'AVP|END']), true)
  assert.equal(parseEnvProbe(['AV_PROBE_CMD=1', 'AVP|END']), false)
  assert.equal(parseCheck(["curl -w 'AVC1|%{http_code}|AVC2\\n'"]), null)
  assert.deepEqual(parseCheck(['AVK|0|AVK', 'AVO|1|AVO', 'AVC1|401|AVC2']), { status: '401', hasKey: false, override: true })
})

test('хост: имя, ключ профиля и способ запуска', () => {
  assert.equal(hostLabel('ssh:projects%20dev'), 'projects dev (SSH)')
  assert.equal(profileKey('local', '\\\\wsl.localhost\\Ubuntu\\home\\u\\p'), 'local#wsl:Ubuntu')
  assert.equal(profileKey('local', 'C:\\p'), 'local')
  assert.equal(hostFromWorkspaceId('identity:wt2:runtime%3Aenv-1:inst'), 'runtime:env-1')
  assert.equal(hostFromWorkspaceId('repo::/p'), null)
  assert.equal(defaultVia('local'), 'hook')
  assert.equal(defaultVia('runtime:x'), 'terminal')
  assert.equal(hostHome('cmd', '/home/u'), null)
})

test('хук: свой запуск отличается от чужого при разных формах id', () => {
  const workspace = { id: 'identity:wt2:local:a', path: '/home/u/demo' }
  assert.ok(isSameWorkspace('repo::/home/u/demo/', workspace))
  assert.ok(isSameWorkspace('identity:wt2:local:a', workspace))
  assert.ok(!isSameWorkspace('repo::/home/u/other', workspace))
  assert.ok(!isSameWorkspace('identity:wt2:local:b', workspace))
  assert.ok(!isSameWorkspace(null, workspace))
  assert.ok(!isSameWorkspace('folder:x', workspace))
  assert.ok(isSameWorkspace('folder:x', { id: 'folder:x', path: '/p' }))
  assert.ok(isSameWorkspace('repo::/p', { id: 'identity:wt2:local:a', path: '' }))
})
