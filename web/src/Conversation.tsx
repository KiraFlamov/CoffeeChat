import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { CryptoWorker } from '@coffeechat/crypto';

type Thread = Awaited<ReturnType<CryptoWorker['api']['queueText']>>;
type Network = 'online' | 'offline' | 'error';

export function useMessages(worker: RefObject<CryptoWorker | null>) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [network, setNetwork] = useState<Network>('online');
  const [connection, setConnection] = useState(0);
  const requested = useRef(true);
  const reload = useCallback(() => {
    requested.current = true;
  }, []);
  useEffect(() => {
    let stopped = false,
      revision = -1,
      next = 0,
      retries = 0;
    let timer: ReturnType<typeof setTimeout>;
    let interval = 45000;
    const tick = async () => {
      const api = worker.current?.api;
      if (stopped || !api) return;
      try {
        const status = await api.journalStatus();
        const online = status.online && navigator.onLine;
        if (online) setConnection(status.connection);
        if (!online) setNetwork('offline');
        const event = requested.current || revision !== status.revision;
        if (event || Date.now() >= next) {
          requested.current = false;
          revision = status.revision;
          const updated = await api.messages(online);
          interval = event || retries ? 45000 : Math.min(180000, interval * 2);
          next = Date.now() + (online && updated.some((t) => t.receiptsPending) ? 5000 : interval);
          setThreads(updated);
          retries = 0;
          setNetwork(online ? 'online' : 'offline');
        }
      } catch {
        setNetwork(navigator.onLine ? 'error' : 'offline');
        next = Date.now() + Math.min(30000, 2000 * 2 ** Math.min(4, retries++));
        try {
          setThreads(await api.messages(false));
        } catch {
          return;
        }
      } finally {
        if (!stopped) timer = setTimeout(tick, 600);
      }
    };
    window.addEventListener('online', reload);
    window.addEventListener('offline', reload);
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener('online', reload);
      window.removeEventListener('offline', reload);
    };
  }, [worker, reload]);

  async function send(group: string, text: string) {
    const api = worker.current?.api;
    if (!api) throw Error();
    const updated = await api.queueText(group, text);
    setThreads((all) => all.map((c) => (c.group === group ? updated : c)));
    reload();
  }
  return { threads, network, send, reload, connection };
}

const copy = {
  ru: {
    back: '← Все чаты',
    empty: 'Здесь начнётся ваша переписка',
    label: 'Сообщение',
    send: 'Отправить',
    pending: 'В очереди',
    mine: 'Вы',
    peer: 'Собеседник',
    failure: 'Не удалось сохранить сообщение. Текст остался в поле ввода.',
    limit: 'Сообщение длиннее 4096 байт.',
    retry: 'Повторить',
  },
  en: {
    back: '← All chats',
    empty: 'Start your conversation',
    label: 'Message',
    send: 'Send',
    pending: 'Queued',
    mine: 'You',
    peer: 'Contact',
    failure: 'Could not save your message. Your draft is still here.',
    limit: 'Message exceeds 4096 bytes.',
    retry: 'Retry',
  },
};
export function Conversation({
  thread,
  lang,
  back,
  send,
  notice,
  retry,
}: {
  thread: Pick<Thread, 'peer' | 'lines' | 'group'>;
  lang: keyof typeof copy;
  back: () => void;
  send: (group: string, text: string) => Promise<void>;
  notice: string;
  retry: () => void;
}) {
  const t = copy[lang];
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const tooLong = new TextEncoder().encode(draft).length > 4096;
  const disabled = saving || tooLong || !draft.trim();
  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread.lines.length]);
  async function submit() {
    if (disabled) return;
    setSaving(true);
    setFailed(false);
    try {
      await send(thread.group, draft);
      setDraft('');
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
      input.current?.focus();
    }
  }
  return (
    <section className="conversation">
      <button type="button" className="textButton" onClick={back}>
        {t.back}
      </button>
      <strong>{t.peer}</strong>
      <code>{thread.peer}</code>
      {notice && (
        <div role="status">
          {notice}{' '}
          <button type="button" className="textButton" onClick={retry}>
            {t.retry}
          </button>
        </div>
      )}
      <div role="log" ref={log} className="messages">
        {!thread.lines.length && <p>{t.empty}</p>}
        {thread.lines.map((l) => (
          <div data-testid="bubble" key={l.key} className={l.mine ? 'mine' : 'theirs'}>
            <small>{l.mine ? t.mine : t.peer}</small>
            <div>{l.text}</div>
            {l.pending && <small data-testid="queued">{t.pending}</small>}
          </div>
        ))}
      </div>
      <textarea
        aria-label={t.label}
        placeholder={t.label}
        rows={2}
        ref={input}
        value={draft}
        readOnly={saving}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      {(tooLong || failed) && <p role="alert">{tooLong ? t.limit : t.failure}</p>}
      <button
        type="button"
        className="primary"
        data-testid="send"
        disabled={disabled}
        onClick={() => void submit()}
      >
        {t.send}
      </button>
    </section>
  );
}
