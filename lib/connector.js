import { MANAGE } from './api.js'

const text = (ru, en) => ({ en, ru })
const connect = { kind: 'start', operation: 'connect' }
const connectLabel = text('Подключить Arckép', 'Connect Arckép')
const warning = text(
  'Укажите общий лимит в Arckép. Агент сможет тратить деньги в его пределах без подтверждения каждого запроса. Доступ действует для всего профиля DSH.',
  'Set a total spending limit in Arckép. The agent can spend up to that limit without further confirmation. Access is shared across this DSH profile.',
)
const refresh = { command: { kind: 'start', operation: 'check' }, label: text('Обновить', 'Refresh') }
const disconnect = {
  command: { kind: 'start', operation: 'disconnect' },
  label: text('Отключить', 'Disconnect'),
  confirm: {
    title: text('Отключить Arckép?', 'Disconnect Arckép?'),
    body: text('Arckép отзовёт доступ только у этого профиля DSH.', 'Only this DSH profile will lose its device access.'),
    label: text('Отключить', 'Disconnect'),
  },
}

function present({ account, operation }) {
  const { profile, error, stored, unconfirmed } = account
  const view = { buttons: [], notes: [] }
  if (operation?.kind === 'connect') {
    view.phase = 'connecting'
    view.status = text('Подключаем Arckép…', 'Connecting to Arckép…')
    if (operation.code) {
      view.status = text('Сверьте код в Arckép', 'Match this code in Arckép')
      view.detail = text(operation.code + ' · ' + MANAGE, operation.code + ' · ' + MANAGE)
      view.buttons.push({ command: { kind: 'open' }, label: text('Открыть Arckép', 'Open Arckép'), variant: 'primary' })
    }
    if (operation.cancellable) view.buttons.push({ command: { kind: 'cancel' }, label: text('Отменить', 'Cancel') })
  } else if (operation) {
    view.phase = 'checking'
    view.status = text('Обновляем…', 'Updating…')
  } else if (profile) {
    view.phase = 'connected'
    view.status = text('Подключение #' + profile.id, 'Connection #' + profile.id)
    view.badge = text('Подключено', 'Connected')
    const left = profile.remaining_rub + ' / ' + profile.limit_rub + ' ₽'
    view.detail = text('Остаток лимита ' + left + ' · в работе ' + profile.reserved_rub + ' ₽',
      'Limit remaining ' + left + ' · reserved ' + profile.reserved_rub + ' ₽')
    view.notes.push({ text: text('Модель и инструменты можно выбрать в настройках Arckép в DSH.',
      'Choose a model and tools in the Arckép section of DSH Settings.') })
    view.buttons.push(refresh, disconnect)
  } else if (stored || error === 'read_only') {
    view.phase = 'unavailable'
    view.status = text('Не удалось проверить доступ', 'Could not verify access')
    view.buttons.push(refresh)
    if (stored) view.buttons.push(disconnect)
  } else {
    view.phase = 'disconnected'
    view.status = text('Нет подключения', 'Disconnected')
    view.connect = connect
    view.buttons.push({ command: connect, label: connectLabel, variant: 'primary' })
  }
  if (unconfirmed) {
    view.failure = { text: text('Проверьте отзыв доступа на ' + MANAGE, 'Verify revocation at ' + MANAGE) }
  } else if (error) {
    view.failure = { text: ({
      denied: text('Вы отклонили подключение.', 'You declined the connection.'),
      expired: text('Код истёк. Подключитесь ещё раз.', 'The code expired. Connect again.'),
      read_only: text('Уберите ключ устройства из окружения DSH.', 'Remove the device key from the DSH environment.'),
    })[error] ?? text('Проверьте связь и доступ в Arckép.', 'Check your connection and permissions in Arckép.') }
  }
  return view
}

export function registration(source) {
  return {
    key: 'dsh-arckep', packageName: 'dsh-arckep', source,
    operations: [
      { kind: 'connect', notice: text('Arckép подключён', 'Arckép connected') },
      { kind: 'check' }, { kind: 'disconnect', notice: text('Arckép отключён', 'Arckép disconnected') },
    ],
    copy: { title: text('Arckép', 'Arckép'), hint: warning, activation: { title: connectLabel, body: warning, connect: connectLabel } },
    present,
  }
}
