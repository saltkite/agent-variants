// Состояния панели для `orca plugin check`: каждое рисуется с настоящим воркером.
import { defineCheck } from 'orca/testing'
import { deepseek, glm, hostResults, posixHost, storeOf } from './fixtures'

export default defineCheck({
  empty: { results: { ...hostResults('local'), 'workspace.readContext': null } },
  localHost: {
    results: hostResults('local'),
    storage: { store: storeOf([deepseek, glm], { local: posixHost }) },
    secrets: { [`token:${glm.id}`]: 'x' }
  },
  orcaServer: {
    results: hostResults('runtime:dev-server'),
    storage: { store: storeOf([deepseek]) }
  },
  damagedStorage: {
    results: hostResults('local'),
    storage: { store: { version: 9, variants: 'nope' } }
  }
})
