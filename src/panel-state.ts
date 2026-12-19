// Состояние панели и обращения к воркеру.
import { atom, plugin, read, set } from 'orca'
import type { ActionResult, PanelState } from './protocol'

/** Запуск ждёт пробу хоста и скрипт установки нового worktree. */
export const LONG = { timeoutMs: 120_000 }

export const state = atom<PanelState | null>(null)
export const loadError = atom<string | null>(null)
/** Что сейчас выполняется: блокирует остальные действия. */
export const busy = atom<string | null>(null)
export const notice = atom<ActionResult | null>(null)

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export async function refresh(): Promise<void> {
  try {
    set(state, await plugin.request('state.get'))
    set(loadError, null)
  } catch (error) {
    set(loadError, messageOf(error))
  }
}

/** Выполняет действие воркера и показывает его итог. */
export async function act(name: string, work: () => Promise<ActionResult>): Promise<boolean> {
  if (read(busy) !== null) {
    return false
  }
  set(busy, name)
  set(notice, null)
  let result: ActionResult
  try {
    result = await work()
  } catch (error) {
    result = { ok: false, message: messageOf(error) }
  }
  set(notice, result)
  set(busy, null)
  await refresh()
  return result.ok
}
