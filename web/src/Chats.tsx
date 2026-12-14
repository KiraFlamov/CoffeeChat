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
        if (target && !next.unavailable) setPeer('');
      } catch {
        setFailed(true);
      } finally {
        setBusy(false);
      }
    },
    [worker],
  );
  useEffect(() => {
    void sync();
  }, [sync]);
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
      <h2>{t.title}</h2>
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
        disabled={busy || !valid}
        onClick={() => void sync(peer)}
      >
        {t.create}
      </button>
      <button type="button" className="textButton" disabled={busy} onClick={() => void sync()}>
        {t.refresh}
      </button>
      <div aria-live="polite">
        {busy ? (
          t.waiting
        ) : failed ? (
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
        {result?.chats.map((c) => (
          <article key={c.group}>
            <strong>{t.peer}</strong>
            <code>{c.peer}</code>
            <strong>{t.group}</strong>
            <code data-testid="group">{c.group}</code>
          </article>
        ))}
      </div>
    </section>
  );
}
