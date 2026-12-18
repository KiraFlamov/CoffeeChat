import { useRooms } from './Rooms';
import { Conversation, useMessages } from './Conversation';
import { useCallback, useEffect, useState, type RefObject } from 'react';
import type { CryptoWorker } from '@coffeechat/crypto';

const labels = {
  ru: {
    title: 'Личные чаты',
    peer: 'ID устройства собеседника',
    create: 'Создать чат',
    refresh: 'Обновить',
    waiting: 'Проверяем приглашения…',
    error: 'Не удалось синхронизировать чаты. Повторите попытку.',
    missing: 'Проверьте ID и попросите собеседника открыть приложение для обновления ключей.',
    warning: 'Часть приглашений не удалось обработать. Обновите список.',
    group: 'ID чата',
    empty: 'Чатов пока нет',
    copy: 'Скопировать мой ID',
    copied: 'ID скопирован',
  },
  en: {
    title: 'Direct chats',
    peer: 'Contact’s device ID',
    create: 'Create chat',
    refresh: 'Refresh',
    waiting: 'Checking invitations…',
    error: 'Could not sync chats. Please retry.',
    missing: 'Check the ID and ask your contact to open the app to refresh their keys.',
    warning: 'Some invitations could not be processed. Refresh to retry.',
    group: 'Chat ID',
    empty: 'No chats yet',
    copy: 'Copy my ID',
    copied: 'ID copied',
  },
};
type Status = Awaited<ReturnType<CryptoWorker['api']['syncChats']>>;
export function Chats({
  worker,
  lang,
  device,
}: {
  worker: RefObject<CryptoWorker | null>;
  lang: 'ru' | 'en';
  device: string;
}) {
  const t = labels[lang];
  const { threads, send, reload, network, connection } = useMessages(worker);
  const [selected, select] = useState('');
  const current = threads.find((c) => c.group === selected);
  const [result, setResult] = useState<Status>();
  const [peer, setPeer] = useState('');
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);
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
        if (target && !next.unavailable) setPeer('');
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
  const rooms = useRooms({ worker, device, lang, offline, reload });
  const conversation = rooms.conversation(current, () => select(''));
  if (current?.events && conversation) return conversation;
  if (!current) {
    const group = rooms.conversation();
    if (group) return group;
  }
  if (current)
    return (
      <Conversation
        key={current.group}
        thread={current}
        lang={lang}
        send={send}
        back={() => select('')}
        notice={notice}
        retry={reload}
      />
    );
  const valid = /^[0-9a-f]{32}$/.test(peer) && peer !== device;
  return (
    <section className="chats">
      <button
        className="textButton"
        type="button"
        onClick={() =>
          void navigator.clipboard.writeText(device).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
      >
        {copied ? t.copied : t.copy}
      </button>
      {rooms.panel}
      <h2>{t.title}</h2>
      {notice && <p role="status">{notice}</p>}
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
              if (!busy && valid) void sync(peer);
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
      <button
        type="button"
        className="textButton"
        disabled={busy}
        onClick={() => {
          rooms.refresh();
          void sync();
        }}
      >
        {t.refresh}
      </button>
      <div aria-live="polite">
        {busy ? (
          t.waiting
        ) : failed && !offline ? (
          <p role="alert">{t.error}</p>
        ) : (
          result && (
            <div data-testid="ready">
              {result.unavailable || !result.available ? <p role="alert">{t.missing}</p> : null}
              {result.warning && <p role="alert">{t.warning}</p>}
              {!result.chats.length && t.empty}
            </div>
          )
        )}
        {(threads.length >= (result?.chats.length ?? 0) ? threads : (result?.chats ?? [])).map(
          (c) => (
            <article key={c.group}>
              <strong>{t.peer}</strong>
              <code>{c.peer}</code>
              <strong>{t.group}</strong>
              <code data-testid="group">{c.group}</code>
              <button
                type="button"
                className="textButton"
                data-testid="open-chat"
                onClick={() => {
                  select(c.group);
                  reload();
                }}
              >
                {lang === 'ru' ? 'Открыть чат →' : 'Open chat →'}
              </button>
            </article>
          ),
        )}
      </div>
    </section>
  );
}
