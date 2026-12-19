// Форма варианта: создание, изменение, предпросмотр команды и проверка endpoint.
import {
  atom,
  Button,
  Callout,
  Checkbox,
  CodeView,
  Collapsible,
  Field,
  Heading,
  Input,
  plugin,
  RadioGroup,
  read,
  Row,
  Select,
  set,
  Stack,
  Text,
  Textarea,
  update
} from 'orca'
import { asVariant, buildLaunch, errorText } from './command'
import { act, busy, LONG, notice, refresh, state } from './panel-state'
import type { PanelState, VariantView } from './protocol'
import {
  ALL_HOSTS,
  FAVORITE_SLOTS,
  formatArgsText,
  formatEnvText,
  normalizeDraft,
  parseArgsText,
  parseEnvText,
  validateDraft,
  type DraftErrors,
  type VariantDraft
} from './store'

type FormValues = {
  id?: string
  name: string
  hosts: string[]
  baseUrl: string
  model: string
  smallModel: string
  tokenKind: 'ref' | 'secret'
  refName: string
  /** Новый ключ. Живёт только в памяти панели до сохранения. */
  secret: string
  hasSecret: boolean
  loadEnvFile: boolean
  envText: string
  argsText: string
  binary: string
  configDir: string
  favorite: string
}

/** null: открыт список. */
export const form = atom<FormValues | null>(null)
const errors = atom<DraftErrors>({})

export function openForm(variant: VariantView | null, hostId: string | null): void {
  set(errors, {})
  set(notice, null)
  set(form, {
    ...(variant ? { id: variant.id } : {}),
    name: variant?.name ?? '',
    hosts: variant?.hosts ?? (hostId ? [hostId] : [ALL_HOSTS]),
    baseUrl: variant?.baseUrl ?? '',
    model: variant?.model ?? '',
    smallModel: variant?.smallModel ?? '',
    tokenKind: variant?.token.kind ?? 'ref',
    refName: variant?.token.kind === 'ref' ? variant.token.name : '',
    secret: '',
    hasSecret: variant?.hasSecret ?? false,
    loadEnvFile: variant ? variant.loadEnvFile === true : true,
    envText: formatEnvText(variant?.extraEnv ?? {}),
    argsText: formatArgsText(variant?.extraArgs ?? []),
    binary: variant?.binary ?? '',
    configDir: variant?.configDirOverride ?? '',
    favorite: variant?.favorite ? String(variant.favorite) : 'none'
  })
}

function edit(change: Partial<FormValues>): void {
  update(form, (values) => values && { ...values, ...change })
}

function toDraft(values: FormValues): { draft: VariantDraft; errors: DraftErrors } {
  const env = parseEnvText(values.envText)
  const args = parseArgsText(values.argsText)
  const favorite = FAVORITE_SLOTS.find((slot) => String(slot) === values.favorite)
  return {
    draft: normalizeDraft({
      ...(values.id ? { id: values.id } : {}),
      name: values.name,
      baseAgent: 'claude',
      hosts: values.hosts,
      baseUrl: values.baseUrl,
      model: values.model,
      smallModel: values.smallModel,
      token:
        values.tokenKind === 'secret' ? { kind: 'secret' } : { kind: 'ref', name: values.refName },
      loadEnvFile: values.loadEnvFile && values.tokenKind === 'ref',
      extraEnv: env.env,
      extraArgs: args.args,
      binary: values.binary,
      configDirOverride: values.configDir,
      ...(favorite ? { favorite } : {})
    }),
    errors: {
      ...(env.error ? { extraEnv: env.error } : {}),
      ...(args.error ? { extraArgs: args.error } : {})
    }
  }
}

function problemsOf(values: FormValues, current: PanelState): DraftErrors {
  const { draft, errors: textErrors } = toDraft(values)
  return {
    ...validateDraft(draft, {
      variants: current.variants,
      hasSecret: values.hasSecret || values.secret !== '',
      secretsAvailable: current.secretsAvailable
    }),
    ...textErrors
  }
}

async function save(): Promise<void> {
  const values = read(form)
  const current = read(state)
  if (!values || !current || read(busy) !== null) {
    return
  }
  const found = problemsOf(values, current)
  set(errors, found)
  if (Object.keys(found).length) {
    return
  }
  set(busy, 'save')
  try {
    const result = await plugin.request('variant.save', {
      draft: toDraft(values).draft,
      ...(values.tokenKind === 'secret' && values.secret ? { secret: values.secret } : {})
    })
    if (result.ok) {
      set(form, null)
      set(notice, { ok: true, message: `«${values.name.trim()}» сохранён` })
      await refresh()
    } else {
      set(errors, result.errors)
    }
  } catch (error) {
    set(errors, { form: errorText(error) })
  } finally {
    set(busy, null)
  }
}

async function check(): Promise<void> {
  const values = read(form)
  const current = read(state)
  if (!values || !current) {
    return
  }
  // Проверке нужны только адрес и ключ; остальные поля могут быть ещё пустыми.
  const { baseUrl, token, form: other } = problemsOf({ ...values, hasSecret: true }, current)
  const found: DraftErrors = {
    ...(baseUrl ? { baseUrl } : {}),
    ...(token ? { token } : {}),
    ...(other ? { form: other } : {})
  }
  set(errors, found)
  if (!Object.keys(found).length) {
    await act('check', () => plugin.request('variant.check', { draft: toDraft(values).draft }, LONG))
  }
}

function Preview({ values, current }: { values: FormValues; current: PanelState }) {
  const profile = current.context?.profile
  let text: string | null = null
  let hint = 'Заполните адрес, модель и ключ, чтобы увидеть команду.'
  if (!profile) {
    hint = 'Команда появится, когда определится shell хоста.'
  } else {
    const found = problemsOf({ ...values, hasSecret: true }, current)
    if (!found.baseUrl && !found.model && !found.token && !found.extraEnv && !found.extraArgs) {
      try {
        text = buildLaunch(asVariant(toDraft(values).draft), profile).command
      } catch (error) {
        hint = errorText(error)
      }
    }
  }
  return (
    <Collapsible title="Команда для текущего хоста" description="Ключа в ней нет, только имя переменной">
      {text ? <CodeView label="Команда запуска" code={text} wrap maxHeight="md" /> : <Text muted>{hint}</Text>}
    </Collapsible>
  )
}

export function VariantForm({ values, current }: { values: FormValues; current: PanelState }) {
  const found = read(errors)
  const working = read(busy)
  const everywhere = values.hosts.includes(ALL_HOSTS)
  const hosts = [
    ...current.hosts,
    ...values.hosts
      .filter((id) => id !== ALL_HOSTS && !current.hosts.some((host) => host.id === id))
      .map((id) => ({ id, label: id, available: false }))
  ]
  return (
    <Stack gap="md">
      <Heading level={2}>{values.id ? 'Изменить вариант' : 'Новый вариант'}</Heading>

      <Field label="Название" required error={found.name}>
        <Input
          label="Название"
          labelHidden
          placeholder="Claude DeepSeek"
          value={values.name}
          invalid={Boolean(found.name)}
          onChange={(name) => edit({ name })}
        />
      </Field>
      <Select
        label="На основе агента"
        value="claude"
        options={[{ value: 'claude', label: 'Claude Code' }]}
        onChange={() => undefined}
      />

      <Field label="Хосты" required error={found.hosts}>
        <Stack gap="xs">
          <Checkbox
            label="Все хосты"
            checked={everywhere}
            onChange={(checked) =>
              edit({ hosts: checked ? [ALL_HOSTS] : current.context ? [current.context.hostId] : [] })
            }
          />
          {everywhere
            ? null
            : hosts.map((host) => (
                <Checkbox
                  key={host.id}
                  label={host.available ? host.label : `${host.label} — недоступен`}
                  checked={values.hosts.includes(host.id)}
                  onChange={(checked) =>
                    edit({
                      hosts: checked
                        ? [...values.hosts, host.id]
                        : values.hosts.filter((id) => id !== host.id)
                    })
                  }
                />
              ))}
        </Stack>
      </Field>

      <Field label="URL endpoint" required error={found.baseUrl} description="Без /v1 на конце">
        <Input
          label="URL endpoint"
          labelHidden
          placeholder="http://127.0.0.1:4000"
          value={values.baseUrl}
          invalid={Boolean(found.baseUrl)}
          onChange={(baseUrl) => edit({ baseUrl })}
        />
      </Field>
      <Field label="Модель" required error={found.model}>
        <Input
          label="Модель"
          labelHidden
          placeholder="deepseek-chat"
          value={values.model}
          invalid={Boolean(found.model)}
          onChange={(model) => edit({ model })}
        />
      </Field>
      <Field label="Малая модель" error={found.smallModel} description="Для фоновых задач. Пусто — та же модель">
        <Input
          label="Малая модель"
          labelHidden
          value={values.smallModel}
          onChange={(smallModel) => edit({ smallModel })}
        />
      </Field>

      <Field label="Ключ" required error={found.token}>
        <Stack gap="sm">
          <RadioGroup
            label="Где лежит ключ"
            labelHidden
            value={values.tokenKind}
            options={[
              { value: 'ref', label: 'Переменная на хосте' },
              { value: 'secret', label: 'Секрет Orca', disabled: !current.secretsAvailable }
            ]}
            onChange={(kind) => edit({ tokenKind: kind === 'secret' ? 'secret' : 'ref' })}
          />
          {values.tokenKind === 'ref' ? (
            <Stack gap="sm">
              <Input
                label="Имя переменной"
                placeholder="DEEPSEEK_KEY"
                value={values.refName}
                invalid={Boolean(found.token)}
                onChange={(refName) => edit({ refName })}
              />
              <Checkbox
                label="Загружать .env с хоста"
                description="Файл .orca-variants/.env в домашней папке хоста, строки ИМЯ=значение"
                checked={values.loadEnvFile}
                onChange={(loadEnvFile) => edit({ loadEnvFile })}
              />
            </Stack>
          ) : (
            <Stack gap="xs">
              <Input
                label="Ключ endpoint"
                type="password"
                placeholder={values.hasSecret ? '••••, сохранён' : 'Вставьте ключ'}
                value={values.secret}
                invalid={Boolean(found.token)}
                onChange={(secret) => edit({ secret })}
              />
              <Text muted size="xs">
                Хранится в хранилище ключей ОС на этом компьютере. Работает только там, где Orca
                запускает агентов через хук плагина.
              </Text>
            </Stack>
          )}
        </Stack>
      </Field>

      <Collapsible
        title="Дополнительно"
        defaultOpen={Boolean(
          values.envText || values.argsText || values.binary || values.configDir
        )}
      >
        <Stack gap="md">
          <Field
            label="Доп. переменные"
            error={found.extraEnv}
            description="ИМЯ=значение построчно. Ключи сюда не пишите: значения хранятся открыто"
          >
            <Textarea
              label="Доп. переменные"
              labelHidden
              rows={3}
              value={values.envText}
              invalid={Boolean(found.extraEnv)}
              onChange={(envText) => edit({ envText })}
            />
          </Field>
          <Field label="Доп. аргументы" error={found.extraArgs}>
            <Input
              label="Доп. аргументы"
              labelHidden
              placeholder="--dangerously-skip-permissions"
              value={values.argsText}
              invalid={Boolean(found.extraArgs)}
              onChange={(argsText) => edit({ argsText })}
            />
          </Field>
          <Field label="Путь к CLI на хосте" error={found.binary}>
            <Input
              label="Путь к CLI на хосте"
              labelHidden
              value={values.binary}
              onChange={(binary) => edit({ binary })}
            />
          </Field>
          <Field
            label="Каталог конфигурации"
            error={found.configDirOverride}
            description="Пусто — свой каталог в .orca-variants"
          >
            <Input
              label="Каталог конфигурации"
              labelHidden
              value={values.configDir}
              invalid={Boolean(found.configDirOverride)}
              onChange={(configDir) => edit({ configDir })}
            />
          </Field>
        </Stack>
      </Collapsible>
      <Select
        label="Избранное"
        value={values.favorite}
        options={[
          { value: 'none', label: 'Нет' },
          ...FAVORITE_SLOTS.map((slot) => ({ value: String(slot), label: `Место ${slot}` }))
        ]}
        onChange={(favorite) => edit({ favorite })}
      />

      <Preview values={values} current={current} />
      {found.form ? <Callout tone="danger">{found.form}</Callout> : null}
      <Row gap="xs" wrap>
        <Button variant="solid" disabled={working !== null} onPress={save}>
          Сохранить
        </Button>
        <Button
          variant="outline"
          disabled={working !== null || current.context === null}
          onPress={check}
        >
          {working === 'check' ? 'Проверяю…' : 'Проверить'}
        </Button>
        <Button variant="ghost" onPress={() => set(form, null)}>
          Отмена
        </Button>
      </Row>
    </Stack>
  )
}
