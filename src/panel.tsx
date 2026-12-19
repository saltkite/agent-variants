// Панель «Agent Variants»: текущий хост, список вариантов и форма.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  on,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import { form, openForm, VariantForm } from './form'
import { act, busy, loadError, LONG, notice, refresh, state } from './panel-state'
import type { ContextView, VariantView } from './protocol'
import { allowsHost, isDialect, type Dialect } from './store'

const DIALECTS: readonly { value: Dialect; label: string }[] = [
  { value: 'posix', label: 'bash, zsh или sh' },
  { value: 'powershell', label: 'PowerShell' },
  { value: 'cmd', label: 'cmd' }
]

const deleting = atom<{ id: string; removeFiles: boolean } | null>(null)
const manual = atom<{ dialect: Dialect; home: string } | null>(null)

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('state.changed', () => void refresh()),
    on('workspace.changed', () => void refresh())
  )
  void refresh()
}

/** Адрес без пути: в пути роутера может быть лишнее. */
function endpointHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function Notice() {
  const shown = read(notice)
  return shown ? (
    <Callout tone={shown.ok ? 'success' : 'danger'}>
      <Stack gap="sm">
        <Text>{shown.message}</Text>
        {shown.command ? (
          <CodeView label="Команда для терминала" code={shown.command} wrap maxHeight="md" />
        ) : null}
      </Stack>
    </Callout>
  ) : null
}

function HostCard({ context }: { context: ContextView }) {
  const { profile } = context
  const working = read(busy)
  const draft = read(manual) ?? {
    dialect: profile?.dialect ?? ('posix' as const),
    home: profile?.home ?? ''
  }
  const shell = DIALECTS.find((item) => item.value === profile?.dialect)?.label
  return (
    <Card title={context.name} description={context.hostLabel}>
      <Stack gap="sm">
        <Text muted size="xs">
          {profile
            ? `${shell}, ${profile.home}${profile.manual ? ' (задано вручную)' : ''}`
            : 'Shell определится при первом запуске'}
        </Text>
        <Text muted size="xs">
          {context.via === 'hook'
            ? 'Запуск агентом Orca'
            : 'Запуск обычным терминалом: хук Orca на этом хосте не действует'}
        </Text>
        <Collapsible title="Настройки хоста">
          <Stack gap="sm">
            <Row gap="xs" wrap>
              <Button
                size="sm"
                variant="outline"
                icon="refresh"
                disabled={working !== null}
                onPress={() => act('detect', () => plugin.request('host.detect', undefined, LONG))}
              >
                {working === 'detect' ? 'Определяю…' : 'Определить заново'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                tooltip="Проверяет хук запуска и доставку ключей. Если хук не сработает, обычный claude откроется на мгновение и закроется"
                disabled={working !== null}
                onPress={() => act('host', () => plugin.request('host.check', undefined, LONG))}
              >
                {working === 'host' ? 'Проверяю…' : 'Проверить хост'}
              </Button>
            </Row>
            <Select
              label="Shell терминалов"
              value={draft.dialect}
              options={DIALECTS}
              onChange={(dialect) => isDialect(dialect) && set(manual, { ...draft, dialect })}
            />
            <Input
              label="Домашняя папка"
              placeholder="/home/user"
              value={draft.home}
              onChange={(home) => set(manual, { ...draft, home })}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={working !== null || !draft.home.trim()}
              onPress={async () => {
                if (await act('manual', () => plugin.request('host.setManual', draft))) {
                  set(manual, null)
                }
              }}
            >
              Задать вручную
            </Button>
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  )
}

function DeleteConfirm({ variant }: { variant: VariantView }) {
  const confirm = read(deleting)
  return confirm?.id === variant.id ? (
    <Callout tone="warning" title={`Удалить «${variant.name}»?`}>
      <Stack gap="sm">
        <Checkbox
          label="Удалить и каталог варианта на хостах"
          description="История, сессии и настройки этого варианта пропадут"
          checked={confirm.removeFiles}
          onChange={(removeFiles) => set(deleting, { ...confirm, removeFiles })}
        />
        <Row gap="xs">
          <Button
            size="sm"
            tone="danger"
            disabled={read(busy) !== null}
            onPress={async () => {
              await act('delete', () => plugin.request('variant.delete', confirm, LONG))
              set(deleting, null)
            }}
          >
            Удалить
          </Button>
          <Button size="sm" variant="ghost" onPress={() => set(deleting, null)}>
            Отмена
          </Button>
        </Row>
      </Stack>
    </Callout>
  ) : null
}

function VariantRow({ variant, context }: { variant: VariantView; context: ContextView | null }) {
  const working = read(busy)
  const here = context !== null && allowsHost(variant, context.hostId)
  const launch = (newWorktree: boolean) =>
    act(`launch:${variant.id}`, () =>
      plugin.request('variant.launch', { id: variant.id, newWorktree }, LONG)
    )
  return (
    <Card>
      <Stack gap="sm">
        <Row justify="between" wrap>
          <Text weight="semibold" muted={!here}>
            {variant.name}
          </Text>
          {variant.favorite ? <Badge tone="accent">{`★ ${variant.favorite}`}</Badge> : null}
        </Row>
        <Text muted size="xs">
          {`${variant.model} · ${endpointHost(variant.baseUrl)}`}
        </Text>
        <Text muted size="xs">
          {variant.token.kind === 'ref'
            ? `Ключ: $${variant.token.name} на хосте`
            : variant.hasSecret
              ? 'Ключ: секрет Orca'
              : 'Ключ не сохранён'}
        </Text>
        {context && !here ? (
          <Text muted size="xs">
            Не для этого хоста
          </Text>
        ) : null}
        <Row gap="xs" wrap>
          <Button
            size="sm"
            icon="play"
            disabled={!here || working !== null}
            onPress={() => launch(false)}
          >
            {working === `launch:${variant.id}` ? 'Запускаю…' : 'Запустить'}
          </Button>
          <IconButton
            size="sm"
            icon="branch"
            label={`Запустить «${variant.name}» в новом worktree`}
            tooltip="Запустить в новом worktree"
            disabled={!here || !context?.canCreateWorktree || working !== null}
            onPress={() => launch(true)}
          />
          <IconButton
            size="sm"
            icon="edit"
            label={`Изменить «${variant.name}»`}
            onPress={() => openForm(variant, context?.hostId ?? null)}
          />
          <IconButton
            size="sm"
            icon="copy"
            label={`Дублировать «${variant.name}»`}
            disabled={working !== null}
            onPress={() =>
              act('duplicate', () => plugin.request('variant.duplicate', { id: variant.id }))
            }
          />
          <IconButton
            size="sm"
            icon="delete"
            label={`Удалить «${variant.name}»`}
            onPress={() => set(deleting, { id: variant.id, removeFiles: false })}
          />
        </Row>
        <DeleteConfirm variant={variant} />
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const current = read(state)
  const editing = read(form)
  const failed = read(loadError)
  if (!current) {
    return failed ? (
      <Callout tone="danger" title="Плагин не отвечает">
        <Stack gap="sm">
          <Text>{failed}</Text>
          <Button size="sm" variant="outline" onPress={refresh}>
            Повторить
          </Button>
        </Stack>
      </Callout>
    ) : (
      <Spinner label="Загрузка" />
    )
  }
  if (editing) {
    return (
      <Stack gap="md">
        <VariantForm values={editing} current={current} />
        <Notice />
      </Stack>
    )
  }
  const { context, variants } = current
  return (
    <Stack gap="md">
      {current.warning ? (
        <Callout tone="warning" title="Часть настроек не прочиталась">
          <Stack gap="sm">
            <Text>{current.warning}</Text>
            <Button
              size="sm"
              variant="outline"
              onPress={async () => {
                await plugin.request('warning.dismiss')
                await refresh()
              }}
            >
              Понятно
            </Button>
          </Stack>
        </Callout>
      ) : null}
      {context ? (
        <HostCard context={context} />
      ) : (
        <Callout>Откройте проект, чтобы запустить вариант.</Callout>
      )}
      <Notice />
      <Row justify="between">
        <Heading level={2}>Claude Code</Heading>
        <Button size="sm" variant="outline" icon="add" onPress={() => openForm(null, context?.hostId ?? null)}>
          Новый вариант
        </Button>
      </Row>
      {variants.length ? (
        variants.map((variant) => <VariantRow key={variant.id} variant={variant} context={context} />)
      ) : (
        <EmptyState
          icon="bot"
          title="Вариантов пока нет"
          description="Вариант — это Claude Code со своим endpoint, моделью и ключом."
        />
      )}
    </Stack>
  )
}
