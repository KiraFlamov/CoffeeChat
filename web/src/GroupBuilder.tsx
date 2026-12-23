import { Avatar } from './Icon';
import { useId } from 'react';

type Props = {
  lang: 'ru' | 'en';
  device: string;
  contacts: { peer: string; name: string | undefined }[];
  pending: string[] | undefined;
  ids: string;
  edit: (ids: string) => void;
  busy: boolean;
  offline: boolean;
  create: (peers: string[]) => void;
};

export function GroupBuilder({
  lang,
  device,
  contacts,
  pending,
  ids,
  edit,
  busy,
  offline,
  create,
}: Props) {
  const t = (ru: string, en: string) => (lang === 'ru' ? ru : en);
  const hint = useId();
  const peers = ids
    .trim()
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  const selected = new Set(peers);
  const known = new Map(contacts.filter((c) => c.peer !== device).map((c) => [c.peer, c.name]));
  const issue = selected.has(device)
    ? t('Вы уже владелец. Уберите свой ID.', 'You are already the owner. Remove your ID.')
    : selected.size !== peers.length
      ? t('Один ID указан несколько раз. Уберите повторы.', 'Remove duplicate IDs.')
      : peers.length > 9
        ? t('Можно добавить до 9 человек помимо вас.', 'Choose up to 9 people besides yourself.')
        : peers.some((p) => !/^[a-f0-9]{32}$/.test(p))
          ? t(
              'В каждом ID должно быть 32 символа от 0 до 9 и от a до f.',
              'Each ID must contain 32 characters from 0–9 and a–f.',
            )
          : '';
  const blocked = busy || offline || !!issue || !peers.length;
  return (
    <details className="groupBuilder" open={!!pending}>
      <summary>{t('Создать группу', 'Create group')}</summary>
      <p>
        {t(
          'Вы станете владельцем. Попросите участников скопировать свой ID в разделе «Новый чат».',
          'You will be the owner. Ask members to copy their IDs under “New chat”.',
        )}
      </p>
      {known.size > 0 && (
        <fieldset>
          <legend>{t('Из личных чатов', 'From direct chats')}</legend>
          {Array.from(known, ([id, name]) => (
            <label key={id} className="privacy">
              <input
                type="checkbox"
                checked={selected.has(id)}
                disabled={busy || (!selected.has(id) && selected.size >= 9)}
                onChange={(e) =>
                  edit(
                    (e.target.checked ? [...peers, id] : peers.filter((v) => v !== id)).join(', '),
                  )
                }
              />
              <Avatar id={id} />
              <span>
                {name && <bdi>{name}</bdi>}
                <code>{id}</code>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <label>
        {t('ID устройств через запятую, от 1 до 9', '1–9 device IDs, comma separated')}
        <textarea
          value={ids}
          disabled={busy}
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={!!issue}
          aria-describedby={hint}
          onChange={(e) => edit(e.target.value)}
        />
      </label>
      <p role="status" id={hint}>
        {issue ||
          (offline
            ? t('Для создания группы подключитесь к сети.', 'Reconnect to create a group.')
            : !peers.length
              ? t('Добавьте хотя бы одного участника.', 'Add at least one member.')
              : t('Участники с вами', 'Members including you') +
                ' · ' +
                (peers.length + 1) +
                '/10')}
      </p>
      {pending && (
        <button type="button" disabled={busy} onClick={() => edit(pending.join(', '))}>
          {t('Восстановить список', 'Restore list')}
        </button>
      )}
      <button
        type="button"
        className="primary"
        disabled={blocked}
        onClick={() => {
          const list = [
            t('Создать группу?', 'Create group?'),
            t('Владелец · вы', 'Owner · you'),
            device,
            t('Участники', 'Members'),
            ...peers,
          ];
          if (!blocked && confirm(list.join('\n'))) create(peers);
        }}
      >
        {t('Создать', 'Create')}
      </button>
    </details>
  );
}
