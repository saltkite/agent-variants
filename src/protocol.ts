// Договор панели и воркера: src/panel.tsx и src/worker.ts читают его оба.
import type {
  Dialect,
  DraftErrors,
  HostProfile,
  LaunchVia,
  Variant,
  VariantDraft
} from './store'

export type HostOption = { id: string; label: string; available: boolean }
export type VariantView = Variant & { hasSecret: boolean }

/** Открытое рабочее пространство и его хост. */
export type ContextView = {
  name: string
  hostId: string
  hostLabel: string
  canCreateWorktree: boolean
  via: LaunchVia
  profile: HostProfile | null
}

export type PanelState = {
  context: ContextView | null
  variants: VariantView[]
  hosts: HostOption[]
  profiles: HostProfile[]
  secretsAvailable: boolean
  warning: string | null
  lastVariantId: string | null
}

/** `command` есть, когда Orca не дала запустить, но строку можно вставить в терминал самому. */
export type ActionResult = { ok: boolean; message: string; command?: string }
export type SaveResult = { ok: true; id: string } | { ok: false; errors: DraftErrors }

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: PanelState }
    'variant.save': { input: { draft: VariantDraft; secret?: string }; output: SaveResult }
    'variant.duplicate': { input: { id: string }; output: ActionResult }
    'variant.delete': { input: { id: string; removeFiles: boolean }; output: ActionResult }
    'variant.launch': { input: { id: string; newWorktree: boolean }; output: ActionResult }
    'variant.check': { input: { draft: VariantDraft }; output: ActionResult }
    'host.detect': { output: ActionResult }
    'host.check': { output: ActionResult }
    'host.setManual': { input: { dialect: Dialect; home: string }; output: ActionResult }
    'warning.dismiss': { output: null }
  }
  interface PluginPanelEvents {
    'state.changed': null
  }
}
