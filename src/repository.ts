// Чтение и запись хранилища по одному: параллельные изменения не теряются, а повреждённые данные
// сначала копируются и только потом заменяются.
import type { OrcaWorkerApi } from 'orca/worker'
import { parseStore, STORE_KEY, type Store } from './store'

const WARNING_KEY = 'warning'

export type Repository = {
  read(): Promise<Store>
  update(change: (store: Store) => Store): Promise<Store>
  warning(): Promise<string | null>
  dismissWarning(): Promise<void>
}

export function openRepository(orca: OrcaWorkerApi): Repository {
  let tail: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work)
    tail = run.catch(() => undefined)
    return run
  }

  async function load(): Promise<Store> {
    const raw = await orca.storage.get(STORE_KEY)
    const { store, problem } = parseStore(raw)
    if (problem) {
      const backup = `store.backup.${Date.now()}`
      await orca.storage.set(backup, raw)
      await orca.storage.set(WARNING_KEY, `${problem}. Исходные данные сохранены под ключом ${backup}`)
      await orca.storage.set(STORE_KEY, store)
      orca.log(`storage: damaged data copied to ${backup}`)
    }
    return store
  }

  return {
    read: () => inTurn(load),
    update: (change) =>
      inTurn(async () => {
        // Поля со значением undefined Orca не принимает: убираем их, как это делает JSON.
        const next: Store = JSON.parse(JSON.stringify(change(await load())))
        await orca.storage.set(STORE_KEY, next)
        return next
      }),
    async warning() {
      const value = await orca.storage.get(WARNING_KEY)
      return typeof value === 'string' ? value : null
    },
    dismissWarning: () => orca.storage.delete(WARNING_KEY)
  }
}
