// Общие данные тестов и сценариев `orca plugin check`.
import type { HostProfile, Store, Variant } from './store'

export const deepseek: Variant = {
  id: 'v_deepseek1',
  name: 'Claude DeepSeek',
  baseAgent: 'claude',
  hosts: ['*'],
  baseUrl: 'http://127.0.0.1:4000',
  model: 'deepseek-chat',
  token: { kind: 'ref', name: 'DEEPSEEK_KEY' },
  extraEnv: {},
  extraArgs: []
}
export const glm: Variant = {
  ...deepseek,
  id: 'v_glm000001',
  name: 'Claude GLM',
  hosts: ['ssh:dev-server'],
  baseUrl: 'https://router.example/glm',
  model: 'glm-5',
  token: { kind: 'secret' },
  favorite: 1
}
export const posixHost: HostProfile = {
  hostId: 'local',
  dialect: 'posix',
  home: '/home/u',
  sep: '/',
  detectedAt: 1
}
export const powershellHost: HostProfile = {
  ...posixHost,
  dialect: 'powershell',
  home: 'C:\\Users\\u',
  sep: '\\'
}
export const cmdHost: HostProfile = { ...powershellHost, dialect: 'cmd' }

export const storeOf = (variants: Variant[], hosts: Store['hosts'] = {}): Store => ({
  version: 1,
  variants,
  hosts
})

export const workspaceRow = (hostId: string, over: Record<string, unknown> = {}) => ({
  id: 'identity:wt2:host:one',
  kind: 'worktree',
  name: 'demo',
  project: 'demo',
  projectId: 'repo-1',
  path: '/home/u/demo',
  branch: 'main',
  hostId,
  ...over
})
export const focused = {
  workspaceId: 'identity:wt2:host:one',
  branch: 'main',
  displayName: 'demo',
  terminals: []
}
export const hostResults = (hostId: string): Record<string, unknown> => ({
  'workspace.readContext': focused,
  'workspace.list': { workspaces: [workspaceRow(hostId)], truncated: false },
  'project.list': {
    projects: [{ id: 'repo-1', name: 'demo', kind: 'git', hostId, path: '/home/u/demo' }],
    truncated: false
  },
  'secrets.protection': { status: 'os-keyring' },
  'statusBar.update': { ok: true },
  'notifications.show': { delivered: true },
  'terminal.focus': { focused: true },
  'terminal.close': { closed: true }
})
