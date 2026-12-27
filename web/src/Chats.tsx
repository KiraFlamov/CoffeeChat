import { useMedia } from './useMedia';
import { Avatar, Icon } from './Icon';
import { Coffee } from './Coffee';
import { useRef, type ReactNode } from 'react';
import { ChatSummary } from './MessageMeta';
import { useRooms } from './Rooms';
import { Conversation, useMessages, type LegacyDraft } from './Conversation';
import { useCallback, useEffect, useState, type RefObject } from 'react';
import type { CryptoWorker } from '@coffeechat/crypto';

const labels = {
  ru: {
    peer: 'ID устройства собеседника',
    create: 'Создать чат',
    refresh: 'Обновить',
    waiting: 'Проверяем приглашения…',
    error: 'Не удалось синхронизировать чаты. Повторите попытку.',
    missing: 'Проверьте ID и попросите собеседника открыть приложение для обновления ключей.',
    warning: 'Часть приглашений не удалось обработать. Обновите список.',

    empty: 'Начните переписку',
    copy: 'Скопировать мой ID',
    copied: 'ID скопирован',
  },
  en: {
    peer: 'Contact’s device ID',
    create: 'Create chat',
    refresh: 'Refresh',
    waiting: 'Checking invitations…',
    error: 'Could not sync chats. Please retry.',
    missing: 'Check the ID and ask your contact to open the app to refresh their keys.',
    warning: 'Some invitations could not be processed. Refresh to retry.',

    empty: 'Start a conversation',
    copy: 'Copy my ID',
    copied: 'ID copied',
  },
};
type Status = Awaited<ReturnType<CryptoWorker['api']['syncChats']>>;
export function Chats({
  worker,
  compact,
  toggle,
  appearance,
  language,
  lock,
  devicePanel,
  lang,
  device,
}: {
  compact: boolean;
  toggle: () => void;
  appearance: ReactNode;
  language: ReactNode;
  lock: () => void;
  devicePanel: (visible: boolean) => ReactNode;
  worker: RefObject<CryptoWorker | null>;
  lang: 'ru' | 'en';
  device: string;
}) {
  const t = labels[lang],
    ru = lang === 'ru';
  const tabs = {
    appearance: ru ? 'Оформление' : 'Appearance',
    privacy: ru ? 'Приватность' : 'Privacy',
    profile: ru ? 'Профиль' : 'Profile',
    device: ru ? 'Устройство' : 'Device',
  };
  const [page, show] = useState<keyof typeof tabs | 'new' | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  function open(next: NonNullable<typeof page>) {
    show(next);
    dialog.current?.showModal();
    if (dialog.current) dialog.current.scrollTop = 0;
  }
  function close() {
    dialog.current?.close();
    show(null);
  }
  const settings = ru ? 'Настройки' : 'Settings';
  const gear = (
    <button
      type="button"
      className="textButton gear"
      aria-label={settings}
      onClick={() => open('appearance')}
    >
      <Icon name="settings" />
    </button>
  );
  const { threads, send, reload, network, connection, revisionSeen } = useMessages(worker);
  const [query, search] = useState('');

  const filter = query.trim().toLocaleLowerCase();
  const [selected, select] = useState('');
  const current = threads.find((c) => c.group === selected);
  const [result, setResult] = useState<Status>();
  const [peer, setPeer] = useState('');
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [legacyDrafts] = useState(() => new Map<string, LegacyDraft>());
  const [copied, setCopied] = useState<boolean>();
  const sync = useCallback(
    async (target?: string) => {
      const w = worker.current;
      if (!w) return;
      setBusy(true);
      setFailed(false);
      try {
        const next = await w.api.syncChats(target);
        setResult(next);
        reload();
        if (target && !next.unavailable && next.available) {
          setPeer('');
          search('');
          close();
        }
      } catch {
        setFailed(true);
      } finally {
        setBusy(false);
      }
    },
    [worker, reload],
  );
  useEffect(() => {
    if (connection) void sync();
    else setBusy(false);
  }, [sync, connection]);
  const offline = network === 'offline';
  useEffect(() => {
    if (!offline && failed && !result && network === 'online') {
      const retry = setTimeout(() => void sync(), 10000);
      return () => clearTimeout(retry);
    }
  }, [failed, offline, result, network, sync]);
  const notice = offline
    ? lang === 'ru'
      ? 'Нет сети. Сообщения сохранятся на устройстве.'
      : 'Offline. Messages will stay on this device.'
    : network === 'error'
      ? t.error
      : '';
  const rooms = useRooms({
    covered: !!page,
    settingsButton: gear,
    created: () => {
      select('');
      search('');
      close();
    },
    worker,
    device,
    lang,
    offline,
    reload,
    filter,
    contacts: threads.map((c) => ({
      peer: c.peer,
      face: c.avatars?.[c.peer]?.id,
      name: c.names?.[c.peer]?.name,
    })),
  });
  const add = (
    <button
      type="button"
      className="add"
      data-testid={rooms.builder ? 'groups-enabled' : undefined}
      aria-label={ru ? 'Новый чат' : 'New chat'}
      onClick={() => open('new')}
    >
      <Icon name="plus" />
    </button>
  );

  const byGroup = new Map(threads.map((thread) => [thread.group, thread]));
  const direct = (
    threads.length >= (result?.chats.length ?? 0) ? threads : (result?.chats ?? [])
  ).filter((c) =>
    [c.peer, c.group, byGroup.get(c.group)?.names?.[c.peer]?.name].some((v) =>
      v?.toLocaleLowerCase().includes(filter),
    ),
  );
  const find = (
    <label className="searchChats">
      <Icon name="search" />
      <input
        type="search"
        aria-label={lang === 'ru' ? 'Поиск чатов' : 'Search chats'}
        placeholder={lang === 'ru' ? 'Поиск по имени или ID' : 'Search by name or ID'}
        value={query}
        onChange={(e) => search(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.preventDefault();
        }}
      />
    </label>
  );
  const conversation = current?.events
    ? rooms.conversation(current, () => select(''), revisionSeen)
    : !current
      ? rooms.conversation()
      : null;
  const links = [
    ...rooms.matches.map((r) => ({
      group: r.group,
      title: r.title || r.group.slice(0, 8),
      epoch: r.epoch,
      fallback: undefined,
      posts: r.posts,
      room: true,
      id: r.group,
      archived: !!r.ended,
    })),
    ...direct.map((c) => {
      const v = byGroup.get(c.group);
      return {
        group: c.group,
        title: v?.names?.[c.peer]?.name || c.peer.slice(0, 8),
        epoch: v?.epoch ?? '',
        fallback: v?.lines.at(-1)?.text,
        posts: v?.posts,
        room: false,
        id: c.peer,
        archived: false,
      };
    }),
  ];

  const active =
    conversation ??
    (current ? (
      <Conversation
        key={current.group}
        settingsButton={gear}
        thread={current}
        drafts={legacyDrafts}
        lang={lang}
        send={send}
        back={() => select('')}
        notice={notice}
        retry={reload}
      />
    ) : null);
  const valid = /^[0-9a-f]{32}$/.test(peer) && peer !== device;

  const refresh = (
    <button
      type="button"
      className="textButton"
      aria-label={t.refresh}
      disabled={busy}
      onClick={() => {
        rooms.refresh();
        void sync();
      }}
    >
      <Icon name="refresh" />
    </button>
  );
  const alerts = (
    <>
      {rooms.notice}
      {failed && !offline && <p role="alert">{t.error}</p>}
      {result?.warning && <p role="alert">{t.warning}</p>}
    </>
  );
  const mobile = useMedia('(max-width: 670px)');
  const empty = !filter && !links.length && !busy && !failed;
  const emptyState = empty && (
    <div className="emptyChats">
      <Coffee />
      <h2>{t.empty}</h2>
      <p>
        {ru
          ? 'Попросите у собеседника ID устройства, чтобы начать переписку.'
          : 'Ask your contact for their device ID to start chatting.'}
      </p>
      <button type="button" className="primary" onClick={() => open('new')}>
        {ru ? 'Новый чат' : 'New chat'}
      </button>
    </div>
  );
  return (
    <div className="workspace" data-active={!!active}>
      <nav className="threadNav" aria-label={ru ? 'Чаты' : 'Chats'}>
        <div className="brand">
          <Icon name="coffee" />
          <span>CoffeeChat</span>
          {add}
          <button
            type="button"
            className="toggleNav"
            aria-label={ru ? 'Переключить ширину списка' : 'Toggle list width'}
            aria-expanded={!compact}
            onClick={toggle}
          >
            <Icon name="panel" />
          </button>
        </div>
        {find}
        <div className="threadList" data-testid={result ? 'ready' : undefined}>
          {notice && <p role="status">{notice}</p>}
          {!page && alerts}
          {busy && !result && <p role="status">{t.waiting}</p>}
          {filter && !direct.length && !rooms.matches.length && (
            <span role="status">{lang === 'ru' ? 'Ничего не найдено' : 'No matches'}</span>
          )}

          {mobile && emptyState}
          {rooms.upgrade}
          {rooms.pending && (
            <button type="button" className="textButton" onClick={() => open('new')}>
              {ru ? 'Продолжить создание группы' : 'Resume group creation'}
            </button>
          )}
          {links
            .sort((a, b) => (b.posts?.at(-1)?.composedAt ?? 0) - (a.posts?.at(-1)?.composedAt ?? 0))
            .map(({ group, id, room, title, epoch, posts, fallback, archived }) => (
              <button
                type="button"
                key={group}
                className="threadLink roomCard"
                data-testid={room ? 'open-group' : 'open-chat'}
                title={title}
                aria-current={(selected || rooms.selected) === group ? 'page' : undefined}
                onClick={() => {
                  select(room ? '' : group);
                  rooms.open(room ? group : '');
                  reload();
                }}
              >
                <ChatSummary
                  title={title}
                  face={room ? undefined : byGroup.get(group)?.avatars?.[id]?.id}
                  id={id}
                  group={room}
                  lang={lang}
                  posts={posts}
                  fallback={fallback}
                  typing={rooms.isTyping(group, epoch)}
                  draft={rooms.draftFor(group) ?? legacyDrafts.get(group)?.text}
                  {...(archived ? { detail: ru ? 'Архив' : 'Archived' } : {})}
                />
              </button>
            ))}
        </div>
        <div className="profileBar">
          <button type="button" aria-label={tabs.profile} onClick={() => open('profile')}>
            <Avatar id={device} face={rooms.savedAvatar} />
            <span>
              <bdi>{rooms.name || device.slice(0, 8)}</bdi>
              <small>{ru ? 'Мой профиль' : 'My profile'}</small>
            </span>
          </button>
          {refresh}
          {gear}
          <button
            type="button"
            className="lockChat"
            aria-label={ru ? 'Заблокировать' : 'Lock'}
            onClick={lock}
          >
            <Icon name="lock" />
          </button>
        </div>
      </nav>
      {active ?? (
        <div className="welcome">
          {empty ? (
            !mobile && emptyState
          ) : (
            <>
              <Coffee />
              <h2>{ru ? 'Выберите чат' : 'Select a chat'}</h2>
            </>
          )}
        </div>
      )}
      <dialog
        ref={dialog}
        className="drawer"
        aria-labelledby="drawerTitle"
        onClose={() => show(null)}
        onClick={(e) => {
          if (
            e.target === e.currentTarget &&
            e.clientX < e.currentTarget.getBoundingClientRect().left
          )
            close();
        }}
      >
        <div className="drawerHeading">
          <h2 id="drawerTitle">{page === 'new' ? (ru ? 'Новый чат' : 'New chat') : settings}</h2>
          <button
            type="button"
            className="lockChat"
            aria-label={ru ? 'Заблокировать' : 'Lock'}
            onClick={lock}
          >
            <Icon name="lock" />
          </button>
          {language}
          <button type="button" aria-label={ru ? 'Закрыть' : 'Close'} onClick={close}>
            <Icon name="close" />
          </button>
        </div>
        {page !== 'new' && (
          <div className="tabs">
            {(Object.keys(tabs) as (keyof typeof tabs)[]).map((key) => (
              <button type="button" key={key} aria-pressed={page === key} onClick={() => show(key)}>
                {tabs[key]}
              </button>
            ))}
          </div>
        )}
        {page && alerts}
        <div hidden={page !== 'appearance'}>{appearance}</div>
        <div hidden={page !== 'privacy'}>{rooms.privacy}</div>
        <div hidden={page !== 'profile'}>{rooms.profile}</div>
        <div hidden={page !== 'device'}>{devicePanel(page === 'device')}</div>
        <div hidden={page !== 'new'} className="chats">
          <button
            className="textButton"
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(device);
                setCopied(true);
              } catch {
                setCopied(false);
              }
            }}
          >
            {copied ? t.copied : t.copy}
          </button>

          {copied === false && (
            <p role="alert">
              {lang === 'ru'
                ? 'Не удалось скопировать ID. Выделите его вручную.'
                : 'Could not copy the ID. Select it manually.'}
              <code>{device}</code>
            </p>
          )}
          <details
            className="newDirect"
            key={result?.chats.length ? 'existing' : 'first'}
            open={!rooms.builder}
          >
            <summary>{lang === 'ru' ? 'Новый личный чат' : 'New direct chat'}</summary>
            <p>
              {lang === 'ru'
                ? 'Попросите собеседника нажать «Скопировать мой ID» в разделе «Новый чат» и передать вам.'
                : 'Ask your contact to use “Copy my ID” under “New chat” and share the code with you.'}
            </p>
            <label>
              {t.peer}
              <input
                autoComplete="off"
                value={peer}
                maxLength={32}
                placeholder="0123456789abcdef…"
                onChange={(e) => setPeer(e.target.value.trim().toLowerCase())}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (!offline && !busy && valid) void sync(peer);
                  }
                }}
              />
            </label>
            <button
              type="button"
              className="primary"
              disabled={offline || busy || !valid}
              onClick={() => void sync(peer)}
            >
              {t.create}
            </button>
          </details>

          {result && (result.unavailable || !result.available) && <p role="alert">{t.missing}</p>}
          {page === 'new' && (rooms.builder || rooms.upgrade)}
        </div>
      </dialog>
    </div>
  );
}
