import { Avatar } from './Icon';
import { useEffect, useId, useRef, useState } from 'react';

type Props = {
  lang: 'ru' | 'en';
  device: string;
  ownFace?: number;
  contacts: { peer: string; face?: number | undefined; name: string | undefined }[];
  pending: string[] | undefined;
  ids: string;
  edit: (ids: string) => void;
  busy: boolean;
  creationFailed?: boolean;
  offline: boolean;
  title: string;
  rename: (title: string) => void;
  create: (peers: string[], title: string) => void;
};

export function GroupBuilder({
  lang,
  device,
  ownFace,
  contacts,
  pending,
  ids,
  edit,
  title,
  rename,
  busy,
  creationFailed,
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
  const name = title.trim();
  const invalidName = new TextEncoder().encode(name).length > 128 || /\p{Cc}/u.test(name);
  const blocked = busy || offline || !!issue || !peers.length || invalidName;
  const [review, setReview] = useState<string>();
  const reviewing = review === ids && !issue && peers.length > 0;
  const heading = useRef<HTMLHeadingElement>(null);
  const summary = useRef<HTMLElement>(null);
  const failure = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (creationFailed) failure.current?.focus();
  }, [creationFailed]);
  useEffect(() => {
    if (reviewing) heading.current?.focus();
  }, [reviewing]);
  const error = creationFailed && (
    <p ref={failure} tabIndex={-1} role="alert">
      {t(
        'Не удалось подтвердить создание группы. Проверьте соединение и повторите с тем же составом.',
        'Could not confirm group creation. Check your connection and retry with the same members.',
      )}
    </p>
  );
  return (
    <details
      className="groupBuilder"
      open={!!pending}
      onToggle={(event) => {
        if (!event.currentTarget.open) setReview(undefined);
      }}
    >
      <summary ref={summary}>{t('Создать группу', 'Create group')}</summary>
      {reviewing ? (
        <div className="groupReview">
          <h3 ref={heading} tabIndex={-1}>
            {t('Проверить состав', 'Review members')} · {peers.length + 1}/10
          </h3>
          {name && (
            <strong>
              <bdi>{name}</bdi>
            </strong>
          )}
          {[device, ...peers].map((id) => (
            <div key={id} className="privacy">
              <Avatar
                id={id}
                face={id === device ? ownFace : contacts.find((c) => c.peer === id)?.face}
              />
              <span>
                <bdi>
                  {id === device
                    ? t('Владелец · вы', 'Owner · you')
                    : known.get(id) || t('Участник', 'Member')}
                </bdi>
                <code>{id}</code>
              </span>
            </div>
          ))}
          {error}
          {offline && (
            <p role="status">
              {t('Для создания группы подключитесь к сети.', 'Reconnect to create a group.')}
            </p>
          )}
          <button
            type="button"
            className="primary"
            disabled={blocked}
            onClick={() => {
              if (!blocked) create(peers, name);
            }}
          >
            {t('Создать группу', 'Create group')}
          </button>
          <button
            type="button"
            className="textButton"
            disabled={busy}
            onClick={() => {
              setReview(undefined);
              summary.current?.focus();
            }}
          >
            {t('Изменить состав', 'Edit members')}
          </button>
        </div>
      ) : (
        <>
          <p>
            {t(
              'Вы станете владельцем. Попросите участников скопировать свой ID в разделе «Новый чат».',
              'You will be the owner. Ask members to copy their IDs under “New chat”.',
            )}
          </p>
          <label>
            {t('Название группы (необязательно)', 'Group name (optional)')}
            <input
              value={title}
              disabled={busy}
              autoComplete="off"
              aria-invalid={invalidName}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.preventDefault();
              }}
              onChange={(e) => rename(e.target.value)}
            />
          </label>
          {invalidName && (
            <p role="alert">
              {t(
                'Сократите название до 128 байт и уберите управляющие символы.',
                'Use up to 128 bytes without control characters.',
              )}
            </p>
          )}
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
                        (e.target.checked ? [...peers, id] : peers.filter((v) => v !== id)).join(
                          ', ',
                        ),
                      )
                    }
                  />
                  <Avatar
                    id={id}
                    face={id === device ? ownFace : contacts.find((c) => c.peer === id)?.face}
                  />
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
          {error}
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
              if (!blocked) setReview(ids);
            }}
          >
            {t('Проверить состав', 'Review members')}
          </button>
        </>
      )}
    </details>
  );
}
