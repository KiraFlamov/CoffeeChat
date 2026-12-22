import { journalFallbackMs, fullRoomRefreshMs } from './syncTiming';
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { CryptoWorker } from '@coffeechat/crypto';
import './rooms.css';
type Api = CryptoWorker['api'];
type Snapshot = Awaited<ReturnType<Api['rooms']>>;
type Room = Snapshot['rooms'][number];
type Thread = Awaited<ReturnType<Api['queueText']>>;
type Event = Parameters<Api['event']>[1];
type Props = {
  worker: RefObject<CryptoWorker | null>;
  device: string;
  lang: 'ru' | 'en';
  offline: boolean;
  reload: () => void;
};
const short = (s: string) => s.slice(0, 8);
const split = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
const valid = (s: string) => /^[a-f0-9]{32}$/.test(s);
export function useRooms({ worker, device, lang, offline, reload }: Props) {
  const [data, set] = useState<Snapshot>(),
    [busy, wait] = useState(false),
    [error, fail] = useState(false);
  const [selected, open] = useState(''),
    [ids, edit] = useState('');
  const t = (ru: string, en: string) => (lang === 'ru' ? ru : en);
  const requested = useRef(true);
  useEffect(() => {
    let stopped = false,
      timer: ReturnType<typeof setTimeout>,
      next = 0,
      full = 0,
      connection = -1,
      revision = -1;
    async function tick() {
      const api = worker.current?.api;
      if (!api?.rooms || stopped) return;
      try {
        const status = await api.journalStatus();
        const changed = status.revision !== revision;
        const online = !offline && status.online;
        const check = online && (status.connection !== connection || Date.now() >= full);
        if (changed || requested.current || check || Date.now() >= next) {
          revision = status.revision;
          requested.current = false;
          if (check) {
            connection = status.connection;
            full = Date.now() + 10000;
          }
          const snapshot = await api.rooms(online, check);
          if (!stopped) set(snapshot);
          if (check && !snapshot.failures.length) full = Date.now() + fullRoomRefreshMs;
          const now = Date.now();
          next = now + (snapshot.failures.length ? 10000 : journalFallbackMs);
          if (online) {
            const retry = snapshot.failures.length ? now + 5000 : now;
            next = Math.min(next, Math.max(retry, snapshot.receiptAt));
          }
        }
      } catch {
        if (!stopped) {
          fail(true);
          set(await api.rooms(false).catch(() => undefined));
          next = Date.now() + 10000;
        }
      } finally {
        if (!stopped) timer = setTimeout(tick, 900);
      }
    }
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [offline, worker]);
  async function run(fn: (api: Api) => Promise<unknown>) {
    const api = worker.current?.api;
    if (!api || busy) return false;
    wait(true);
    fail(false);
    try {
      await fn(api);
      return true;
    } catch {
      fail(true);
      return false;
    } finally {
      requested.current = true;
      reload();
      wait(false);
    }
  }
  const peers = split(ids);
  const room = data?.rooms.find((r) => r.group === selected);
  const notice =
    error || data?.failures.length ? (
      <p role="alert">
        {t(
          'Не удалось завершить действие. Проверьте состав и повторите.',
          'Could not finish. Check membership and retry.',
        )}
      </p>
    ) : null;
  const panel = data && (
    <section className="rooms">
      <h2>{t('Группы', 'Groups')}</h2>
      {notice}
      {!data.enabled ? (
        <details>
          <summary>
            {t('Включить группы и новые сообщения', 'Enable groups and new messages')}
          </summary>
          <p>
            {t(
              'Закройте старые вкладки CoffeeChat. После обновления старые версии не смогут читать новые сообщения.',
              'Close older CoffeeChat tabs. Older clients cannot read new messages after this upgrade.',
            )}
          </p>
          <button
            type="button"
            className="primary"
            disabled={offline || busy}
            onClick={() => void run((api) => api.enableEvents())}
          >
            {t('Обновить это устройство', 'Upgrade this device')}
          </button>
        </details>
      ) : (
        <>
          <label className="privacy">
            <input
              type="checkbox"
              checked={data.reads}
              disabled={busy}
              onChange={() => void run((api) => api.readPrivacy(!data.reads))}
            />
            {t('Отправлять отметки о прочтении', 'Send read receipts')}
          </label>
          {data.rooms.map((r) => (
            <button type="button" key={r.group} className="roomCard" onClick={() => open(r.group)}>
              <b>{r.title || short(r.group)}</b>
              <small>
                {r.ended ? t('Архив', 'Archived') : r.members.length + ' ' + t('уч.', 'members')} →
              </small>
            </button>
          ))}
          <details open={!!data.pending}>
            <summary>{t('Создать группу', 'Create group')}</summary>
            <label>
              {t('ID устройств через запятую, от 1 до 9', '1–9 device IDs, comma separated')}
              <textarea value={ids} onChange={(e) => edit(e.target.value)} />
            </label>
            {data.pending && (
              <button type="button" onClick={() => edit(data.pending?.join(', ') ?? '')}>
                {t('Восстановить список', 'Restore list')}
              </button>
            )}
            <button
              type="button"
              className="primary"
              disabled={
                busy ||
                offline ||
                peers.length < 1 ||
                peers.length > 9 ||
                peers.includes(device) ||
                !peers.every(valid) ||
                new Set(peers).size !== peers.length
              }
              onClick={() =>
                void run(async (api) => {
                  const group = await api.createGroup(peers);
                  open(group);
                  edit('');
                })
              }
            >
              {t('Создать', 'Create')}
            </button>
          </details>
        </>
      )}
    </section>
  );
  const conversation = (pair?: Thread, back?: () => void) => {
    const active = pair?.events
      ? {
          group: pair.group,
          members: [device, pair.peer],
          owner: '',
          people: '',
          title: short(pair.peer),
          posts: pair.posts ?? [],
          drafts: pair.drafts,
          blocked: [],
          epoch: '',
          pending: undefined,
          ended: false,
          leaving: false,
          conflict: false,
        }
      : room;
    if (!active) return null;
    return (
      <Timeline
        key={active.group}
        {...{ worker, device, lang, offline, reload, run, busy, notice }}
        reads={!!data?.reads}
        room={active}
        back={back ?? (() => open(''))}
      />
    );
  };
  return {
    panel,
    conversation,
    refresh: () => {
      requested.current = true;
    },
  };
}
function Timeline({
  worker,
  device,
  lang,
  offline,
  reload,
  room: r,
  back,
  run,
  busy,
  reads,
  notice,
}: Props & {
  room: Room;
  back: () => void;
  busy: boolean;
  reads: boolean;
  notice: React.ReactNode;
  run: (fn: (api: Api) => Promise<unknown>) => Promise<boolean>;
}) {
  const t = (ru: string, en: string) => (lang === 'ru' ? ru : en);
  const [text, set] = useState(''),
    [started, remember] = useState(''),
    [target, invite] = useState(''),
    [title, name] = useState(''),
    [mode, choose] = useState<{ kind: 'edit' | 'reply'; key: string }>();
  const log = useRef<HTMLDivElement>(null),
    input = useRef<HTMLTextAreaElement>(null);
  const owner = r.owner === device,
    group = r.group,
    locked = !!r.ended || !!r.leaving || !!r.blocked.length;
  const post = (action: Event) => run((api) => api.event(group, action, r.people));
  const author = (s: string) => (s === device ? t('Вы', 'You') : short(s));
  const label = t('Сообщение', 'Message');
  const focus = () => input.current?.focus();
  const tooLong = new TextEncoder().encode(text).length > 4096;
  const disabled = busy || locked || !text.trim() || tooLong;
  const signature = r.posts.map((p) => p.key).join();
  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [signature]);
  useEffect(() => {
    const el = log.current;
    if (!el || !reads || !window.IntersectionObserver) return;
    const visible = new Set<string>();
    const report = () => {
      if (!document.hasFocus() || document.visibilityState !== 'visible' || !visible.size) return;
      void worker.current?.api.visible(group, [...visible]).catch(() => undefined);
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const key = e.target.id;
          if (e.intersectionRatio >= 0.95) visible.add(key);
          else visible.delete(key);
        }
        report();
      },
      { root: null, threshold: [0, 0.95] },
    );
    el.querySelectorAll('[data-incoming]').forEach((n) => observer.observe(n));
    window.addEventListener('focus', report);
    document.addEventListener('visibilitychange', report);
    return () => {
      observer.disconnect();
      window.removeEventListener('focus', report);
      document.removeEventListener('visibilitychange', report);
    };
  }, [worker, group, reads, signature]);
  async function submit() {
    if (disabled) return;
    if (
      started &&
      started !== r.people &&
      !confirm(
        t(
          'Состав изменился. Отправить этим участникам?',
          'Members changed. Send to these members?',
        ) +
          '\n' +
          r.members.join('\n'),
      )
    )
      return;
    const original = r.posts.find((p) => p.key === mode?.key);
    if (mode?.kind === 'edit') {
      const extra = r.people.split(',').filter((s) => s && !original?.audience.includes(s));
      if (
        extra.length &&
        !confirm(
          t('Новые участники увидят весь текст правки', 'New recipients will see the full edit') +
            '\n' +
            extra.map((s) => s.split(':')[0]).join('\n'),
        )
      )
        return;
    }
    if (
      await post(
        mode?.kind === 'edit'
          ? { kind: 'edit', target: mode.key, text }
          : { kind: 'text', text, reply: mode?.key },
      )
    ) {
      set('');
      remember('');
      choose(undefined);
      focus();
    }
  }
  function change(kind: 'add' | 'remove' | 'transfer' | 'rotate', who = '') {
    const list =
      kind === 'add'
        ? [...r.members, who]
        : r.members.filter((m) => kind !== 'remove' || m !== who);
    if (
      !confirm(
        t('Подтвердите состав группы', 'Confirm group members') +
          '\n' +
          list.join('\n') +
          '\n' +
          t('Владелец ', 'Owner ') +
          (kind === 'transfer' ? who : r.owner),
      )
    )
      return;
    void run((api) => api.change(group, { kind, target: who, people: r.people, epoch: r.epoch }));
  }
  return (
    <section className="conversation rooms">
      <button type="button" className="textButton" onClick={back}>
        {t('← Все чаты', '← All chats')}
      </button>
      <h2>{r.title || short(group)}</h2>
      {notice}
      {offline && (
        <p role="status">
          {t(
            'Нет сети. Изменения сохранены на устройстве.',
            'Offline. Changes are stored on this device.',
          )}
        </p>
      )}
      {r.ended ? (
        <p>{t('Архив переписки', 'Archived conversation')}</p>
      ) : r.leaving ? (
        <p>{t('Запрос ещё не отправлен', 'Request not sent yet')}</p>
      ) : (
        r.owner && (
          <details>
            <summary>
              {t('Участники', 'Members')} · {r.members.length}/10
            </summary>
            <code>{group}</code>
            {r.members.map((m) => (
              <div key={m} className="person">
                <code>
                  {m === r.owner ? '★ ' : ''}
                  {m}
                </code>
                {owner && m !== device && (
                  <>
                    <button
                      type="button"
                      disabled={busy || offline || locked}
                      onClick={() => change('transfer', m)}
                    >
                      {t('Передать права', 'Transfer ownership')}
                    </button>
                    <button
                      type="button"
                      disabled={busy || offline}
                      onClick={() => change('remove', m)}
                    >
                      {t('Исключить', 'Remove')}
                    </button>
                  </>
                )}
              </div>
            ))}
            {owner && (
              <>
                {r.members.length < 10 && (
                  <label>
                    {t('ID нового участника', 'New device ID')}
                    <input
                      value={target}
                      onChange={(e) => invite(e.target.value.trim().toLowerCase())}
                    />
                    <button
                      type="button"
                      disabled={
                        busy || locked || offline || !valid(target) || r.members.includes(target)
                      }
                      onClick={() => change('add', target)}
                    >
                      {t('Добавить', 'Add')}
                    </button>
                  </label>
                )}
                <label>
                  {t('Название группы', 'Group name')}
                  <input value={title} onChange={(e) => name(e.target.value)} />
                </label>
                <button
                  type="button"
                  disabled={busy || locked || !title.trim()}
                  onClick={() => void post({ kind: 'title', title })}
                >
                  {t('Сохранить название', 'Save name')}
                </button>
              </>
            )}
            <button
              type="button"
              disabled={busy || offline || locked}
              onClick={() => change('rotate')}
            >
              {t('Обновить ключи', 'Rotate keys')}
            </button>
            {owner && r.members.length > 1 ? (
              <p>{t('Перед выходом передайте права.', 'Transfer ownership before leaving.')}</p>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (
                    confirm(
                      t(
                        'Сохранить историю и прекратить участие?',
                        'Keep history and end membership?',
                      ),
                    )
                  )
                    void run((api) => api.leave(group));
                }}
              >
                {owner ? t('Закрыть группу', 'Close group') : t('Выйти из группы', 'Leave group')}
              </button>
            )}
          </details>
        )
      )}
      {r.blocked.length > 0 && (
        <p role="status">
          {t('Обновляем ключи группы. Ожидается исключение', 'Updating keys. Pending removal')}{' '}
          {r.blocked.map(short).join(', ')}
        </p>
      )}
      {r.pending && (
        <p>
          {t('Ожидает подтверждения', 'Pending confirmation')} {r.pending.target}
        </p>
      )}
      {r.conflict && (
        <p role="alert">
          {t(
            'Изменения не применены. Проверьте новый состав.',
            'Changes not applied. Review current members.',
          )}
        </p>
      )}
      <div className="messages" role="log" ref={log}>
        {!r.posts.length && !r.drafts.length && (
          <p>{t('Здесь начнётся ваша переписка', 'Start your conversation')}</p>
        )}
        {r.posts.map((p) => {
          const mine = p.author === device,
            original = r.posts.find((o) => o.key === p.reply);
          const unavailable = t('Сообщение недоступно', 'Message unavailable');
          return (
            <div
              key={p.key}
              id={p.key}
              tabIndex={-1}
              data-incoming={!mine || undefined}
              data-testid="bubble"
              className={mine ? 'mine' : 'theirs'}
            >
              <small>
                {author(p.author)}
                {p.edited && t(' · изменено', ' · edited')}
              </small>
              {p.reply && (
                <button
                  type="button"
                  className="quote"
                  onClick={() => document.getElementById(p.reply ?? '')?.focus()}
                >
                  {original && !original.deleted && !original.missing
                    ? original.text.slice(0, 96)
                    : unavailable}
                </button>
              )}
              {p.deleted ? (
                t('Сообщение удалено', 'Message deleted')
              ) : p.missing ? (
                unavailable
              ) : (
                <>
                  <div>{p.text}</div>
                  {Object.entries(p.reactions).map(([v, emoji]) => (
                    <small key={v}>
                      {emoji} {author(v)}
                    </small>
                  ))}
                  {!locked && (
                    <details>
                      <summary>{t('Действия', 'Actions')}</summary>
                      <button
                        type="button"
                        onClick={() => {
                          choose({ kind: 'reply', key: p.key });
                          focus();
                        }}
                      >
                        {t('Ответить', 'Reply')}
                      </button>
                      {mine && (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              choose({ kind: 'edit', key: p.key });
                              set(p.text);
                              remember(r.people);
                              focus();
                            }}
                          >
                            {t('Изменить', 'Edit')}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (
                                confirm(
                                  t(
                                    'Удалить сообщение? Сохранённые копии могут остаться.',
                                    'Delete message? Saved copies may remain.',
                                  ),
                                )
                              )
                                void post({ kind: 'delete', target: p.key });
                            }}
                          >
                            {t('Удалить', 'Delete')}
                          </button>
                        </>
                      )}
                      <div>
                        {['👍', '❤️', '😂', '😮', '😢', '👎'].map((emoji) => (
                          <button
                            type="button"
                            key={emoji}
                            aria-pressed={p.reactions[device] === emoji}
                            onClick={() =>
                              void post({
                                kind: 'reaction',
                                target: p.key,
                                emoji: p.reactions[device] === emoji ? '' : emoji,
                              })
                            }
                          >
                            {emoji}
                          </button>
                        ))}
                      </div>
                    </details>
                  )}
                  {mine && (
                    <details>
                      <summary>
                        {t('Отправлено', 'Sent')} · {t('Доставлено', 'Delivered')}{' '}
                        {p.delivered.length}/{p.audience.length - 1} · {t('Прочитано', 'Read')}{' '}
                        {p.read.length}/{p.audience.length - 1}
                      </summary>
                      <small>
                        {t('Доставлено', 'Delivered')} {p.delivered.join(', ') || '—'}
                      </small>
                      <small>
                        {t('Прочитано', 'Read')} {p.read.join(', ') || '—'}
                      </small>
                      <small>
                        {t(
                          'Отметка о чтении может быть отключена.',
                          'Read receipts may be turned off.',
                        )}
                      </small>
                    </details>
                  )}
                </>
              )}
            </div>
          );
        })}
        {r.drafts.map((q) => (
          <div key={q.key} className="mine">
            <small data-testid="queued">{t('В очереди', 'Queued')}</small>
            {'text' in q.action ? q.action.text : t('Изменение', 'Change')}
            {q.changed && (
              <>
                <small>
                  {t('Состав изменился', 'Members changed')} {r.members.join(', ')}
                </small>
                <button
                  type="button"
                  onClick={() => void run((api) => api.draft(group, q.key, r.people))}
                >
                  {t('Отправить этому составу', 'Send to these members')}
                </button>
                <button type="button" onClick={() => void run((api) => api.draft(group, q.key))}>
                  {t('Удалить черновик', 'Discard draft')}
                </button>
              </>
            )}
          </div>
        ))}
      </div>
      {!locked && (
        <>
          {mode && (
            <button
              type="button"
              onClick={() => {
                choose(undefined);
                set('');
              }}
            >
              {mode.kind === 'edit' ? t('Правка', 'Edit') : t('Ответ', 'Reply')} ×
            </button>
          )}
          <textarea
            ref={input}
            aria-label={label}
            placeholder={label}
            value={text}
            readOnly={busy}
            onChange={(e) => {
              if (!text) remember(r.people);
              set(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          {tooLong && <p role="alert">{t('Больше 4096 байт', 'Over 4096 bytes')}</p>}
          <button
            type="button"
            className="primary"
            data-testid="send"
            disabled={disabled}
            onClick={() => void submit()}
          >
            {t('Отправить', 'Send')}
          </button>
        </>
      )}
      <button
        type="button"
        className="textButton"
        onClick={() => {
          reload();
          void run((api) => api.rooms(true, true));
        }}
      >
        {t('Обновить', 'Refresh')}
      </button>
    </section>
  );
}
