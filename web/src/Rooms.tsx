import { faces } from './Portrait';
import { Install } from './Install';
import { Avatar, Icon } from './Icon';
import { GroupBuilder } from './GroupBuilder';
import { Receipts, MessageTime, revealDetails } from './MessageMeta';
import { PushSettings } from './PushSettings';
import { journalFallbackMs, fullRoomRefreshMs } from './syncTiming';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { CryptoWorker } from '@coffeechat/crypto';
import './rooms.css';
type Api = CryptoWorker['api'];
type Activity = Awaited<ReturnType<Api['journalStatus']>>['activity'];
type Privacy = Awaited<ReturnType<Api['privacy']>>;
type Draft = {
  typingSent?: boolean;
  text: string;
  started: string;
  mode:
    | { kind: 'reply'; key: string }
    | { kind: 'edit'; key: string; previous: { text: string; started: string; reply?: string } }
    | undefined;
  scroll: number;
};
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
const valid = (s: string) => /^[a-f0-9]{32}$/.test(s);
export function useRooms({
  worker,
  device,
  lang,
  offline,
  reload,
  covered = false,
  settingsButton,
  created,
  filter = '',
  contacts = [],
}: Props & {
  covered?: boolean;
  settingsButton?: React.ReactNode;
  created?: () => void;
  filter?: string;
  contacts?: { peer: string; face?: number | undefined; name: string | undefined }[];
}) {
  const [activity, show] = useState<Activity>();
  const [settings, update] = useState<Privacy>();
  const [name, rename] = useState('');
  const [profileReady, ready] = useState(false);
  const [avatar, selectAvatar] = useState(0);
  const [savedAvatar, saveAvatar] = useState(0);
  const [saved, confirmName] = useState(false);
  const [profileError, invalid] = useState(false);
  const [drafts] = useState(() => new Map<string, Draft>());
  useEffect(() => {
    let stopped = false;
    const api = worker.current?.api;
    if (api?.profile)
      void api
        .profile()
        .then((n) => {
          if (!stopped) {
            rename(n.name);
            selectAvatar(n.avatarId);
            saveAvatar(n.avatarId);
            ready(true);
          }
        })
        .catch(() => invalid(true));
    return () => {
      stopped = true;
    };
  }, [worker]);
  const [data, set] = useState<Snapshot>(),
    [busy, wait] = useState(false),
    [error, fail] = useState(false);
  const [selected, open] = useState(''),
    [ids, edit] = useState('');
  const [groupName, setGroupName] = useState('');
  const [creationFailed, setCreationFailed] = useState(false);
  const [unnamed, setUnnamed] = useState('');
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
        if (!stopped)
          show((prev) =>
            JSON.stringify(prev) === JSON.stringify(status.activity) ? prev : status.activity,
          );
        if (!offline && status.online && status.connection !== connection && api.privacy) {
          void api
            .privacy()
            .then((next) => {
              if (!stopped) update(next);
            })
            .catch(() => {
              if (!stopped) fail(true);
            });
        }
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
  async function run(fn: (api: Api) => Promise<unknown>, onError = () => fail(true)) {
    const api = worker.current?.api;
    if (!api || busy) return false;
    wait(true);
    fail(false);
    try {
      await fn(api);
      return true;
    } catch {
      onError();
      return false;
    } finally {
      requested.current = true;
      reload();
      wait(false);
    }
  }
  async function setPrivacy(key: 'online' | 'typing', value: boolean) {
    if (busy || !settings) return;
    const patch = { [key]: value };
    update({ ...settings, ...patch, pending: true });
    const ok = await run(async (api) => update(await api.privacy(patch)));
    if (!ok) update(settings);
  }

  const room = data?.rooms.find((r) => r.group === selected);
  const titleNotice =
    room && room.group === unnamed && !room.title ? (
      <p role="alert">
        {t(
          'Группа создана. Не удалось сохранить название. Откройте сведения о группе и задайте его ещё раз.',
          'Group created. Could not save the name. Set it again in group details.',
        )}
      </p>
    ) : null;
  const notice =
    error || data?.failures.length ? (
      <p role="alert">
        {t(
          'Не удалось завершить действие. Проверьте состав и повторите.',
          'Could not finish. Check membership and retry.',
        )}
      </p>
    ) : null;
  const matches =
    data?.rooms.filter((r) =>
      [r.title, r.group, ...r.members, ...Object.values(r.names).map((v) => v.name)].some((v) =>
        v?.toLocaleLowerCase().includes(filter),
      ),
    ) ?? [];
  const profile = (
    <section className="settings rooms">
      <div className="profilePreview">
        <Avatar id={device} face={avatar} />
        <bdi>{name.trim() || short(device)}</bdi>
      </div>
      <fieldset className="faceChoices">
        <legend>{t('Аватар', 'Avatar')}</legend>
        {faces.map((pair, index) => {
          const label = pair[lang === 'ru' ? 0 : 1];
          return (
            <button
              type="button"
              className="textButton"
              aria-label={label}
              title={label}
              key={index}
              aria-pressed={avatar === index}
              disabled={busy || !profileReady}
              onClick={() => {
                selectAvatar(index);
                confirmName(false);
                invalid(false);
              }}
            >
              <Avatar id={device} face={index} />
            </button>
          );
        })}
      </fieldset>
      <span className="idLabel">id</span>
      <code>{device}</code>
      <label>
        {t('Отображаемое имя', 'Display name')}
        <input
          value={name}
          disabled={busy || !profileReady}
          aria-invalid={profileError}
          autoComplete="off"
          maxLength={64}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
          }}
          onChange={(e) => {
            rename(e.target.value);
            invalid(false);
            confirmName(false);
          }}
        />
      </label>
      <p>
        {t(
          'Имя и аватар появятся с вашим следующим сообщением в каждом обновлённом чате. Они не подтверждают личность. Имя до 32 символов, для сброса оставьте поле пустым.',
          'Your name and avatar appear with your next message in each upgraded chat. They do not verify identity. Up to 32 characters for names. Leave blank to reset.',
        )}
      </p>
      <button
        type="button"
        disabled={busy || !profileReady}
        onClick={() =>
          void run(async (api) => {
            try {
              const result = await api.profile(name, avatar);
              rename(result.name);
              saveAvatar(result.avatarId);
              invalid(false);
              confirmName(true);
            } catch {
              invalid(true);
            }
          })
        }
      >
        {t('Сохранить профиль', 'Save profile')}
      </button>
      {saved && <span role="status">{t('Профиль сохранён', 'Profile saved')}</span>}
      {profileError && (
        <p role="alert">
          {!profileReady
            ? t(
                'Не удалось загрузить профиль. Откройте приложение заново.',
                'Could not load profile. Reopen the app.',
              )
            : t(
                'Не удалось сохранить профиль. Проверьте имя и повторите.',
                'Could not save profile. Check the name and retry.',
              )}
        </p>
      )}
    </section>
  );
  const privacy = data && (
    <section className="settings rooms">
      {settings?.onlineAvailable && (
        <label className="privacy">
          <input
            type="checkbox"
            checked={settings.online}
            disabled={busy}
            onChange={(e) => void setPrivacy('online', e.target.checked)}
          />
          {t('Показывать, что я в сети', 'Show when I am online')}
        </label>
      )}
      {settings?.typingAvailable && (
        <>
          <label className="privacy">
            <input
              type="checkbox"
              checked={settings.typing}
              disabled={busy}
              onChange={(e) => void setPrivacy('typing', e.target.checked)}
            />
            {t('Показывать, когда я печатаю', 'Show when I am typing')}
          </label>
          <p>
            {t(
              'Набор текста виден даже при скрытом статусе «В сети».',
              'Typing is visible even when online status is hidden.',
            )}
          </p>
        </>
      )}
      {data.enabled && (
        <label className="privacy">
          <input
            type="checkbox"
            checked={data.reads}
            disabled={busy}
            onChange={() => void run((api) => api.readPrivacy(!data.reads))}
          />
          {t('Отправлять отметки о прочтении', 'Send read receipts')}
        </label>
      )}
      <Install lang={lang} registered />
      {settings && (
        <PushSettings
          worker={worker}
          lang={lang}
          settings={settings}
          update={update}
          offline={offline}
        />
      )}
      {!settings && (
        <p role="status">
          {t(
            'Настройки статуса и уведомлений доступны после соединения с сервером.',
            'Connect to load status and notification settings.',
          )}
        </p>
      )}
      {settings?.pending && (
        <p role="status">
          {t('Сервер ещё не подтвердил изменения.', 'Waiting for server confirmation.')}{' '}
          <button
            type="button"
            disabled={busy || offline}
            onClick={() => void run(async (api) => update(await api.privacy()))}
          >
            {t('Повторить', 'Retry')}
          </button>
        </p>
      )}
    </section>
  );
  const upgrade = data && !data.enabled && (
    <details>
      <summary>{t('Включить группы и новые сообщения', 'Enable groups and new messages')}</summary>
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
  );
  const builder = data?.enabled && (
    <section className="rooms">
      <GroupBuilder
        {...{ lang, device, contacts, ids, busy, offline, creationFailed }}
        edit={(value) => {
          setCreationFailed(false);
          edit(value);
        }}
        ownFace={savedAvatar}
        pending={data.pending}
        title={groupName}
        rename={setGroupName}
        create={(peers, title) =>
          void run(
            async (api) => {
              setCreationFailed(false);
              const group = await api.createGroup(peers);
              open(group);
              created?.();
              edit('');
              setGroupName('');
              if (!title) return;
              // Название отправляется отдельным событием только проверенному составу.
              try {
                const snapshot = await api.rooms(false);
                const current = snapshot.rooms.find((r) => r.group === group);
                const expected = new Set([device, ...peers]);
                if (
                  !current ||
                  current.members.length !== expected.size ||
                  !current.members.every((id) => expected.delete(id))
                )
                  throw Error('changed');
                await api.event(group, { kind: 'title', title }, current.people);
              } catch {
                setUnnamed(group);
              }
            },
            () => setCreationFailed(true),
          )
        }
      />
    </section>
  );
  const conversation = (pair?: Thread, back?: () => void, pairRevision = -1) => {
    const active = pair?.events
      ? {
          group: pair.group,
          members: [device, pair.peer],
          owner: '',
          people: '',
          title: pair.names?.[pair.peer]?.name || short(pair.peer),
          avatars: pair.avatars ?? {},
          names: pair.names ?? {},
          posts: pair.posts ?? [],
          drafts: pair.drafts,
          blocked: [],
          epoch: pair.epoch,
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
        {...{ worker, device, lang, offline, reload, run, busy }}
        notice={pair ? notice : (titleNotice ?? notice)}
        covered={covered}
        settingsButton={settingsButton}
        activity={activity}
        drafts={drafts}
        typing={!!settings?.typing && !!settings.typingAvailable && !settings.pending}
        reads={!!data?.reads}
        revision={pair ? pairRevision : (data?.revision ?? -1)}
        ownFace={savedAvatar}
        room={active}
        back={back ?? (() => open(''))}
      />
    );
  };
  return {
    profile,
    savedAvatar,
    privacy,
    upgrade,
    builder,
    name,
    notice,
    pending: data?.pending,
    matches,
    draftFor: (group: string) => drafts.get(group)?.text,
    isTyping: (group: string, epoch: string) =>
      !offline &&
      activity?.group === group &&
      activity.epoch === epoch &&
      activity.typing.length > 0,
    selected,
    open,
    conversation,
    refresh: () => {
      requested.current = true;
    },
  };
}
function Timeline({
  covered,
  settingsButton,
  worker,
  device,
  lang,
  offline,
  reload,
  ownFace,
  revision,
  room: r,
  activity,
  drafts,
  typing,
  back,
  run,
  busy,
  reads,
  notice,
}: Props & {
  covered: boolean;
  settingsButton: React.ReactNode;
  ownFace: number;
  revision: number;
  room: Room;
  activity: Activity | undefined;
  drafts: Map<string, Draft>;
  typing: boolean;
  back: () => void;
  busy: boolean;
  reads: boolean;
  notice: React.ReactNode;
  run: (fn: (api: Api) => Promise<unknown>) => Promise<boolean>;
}) {
  const t = (ru: string, en: string) => (lang === 'ru' ? ru : en);
  const [draft] = useState(() => drafts.get(r.group));
  const [text, set] = useState(draft?.text ?? ''),
    [started, remember] = useState(draft?.started ?? ''),
    [target, invite] = useState(''),
    [title, name] = useState(''),
    [mode, choose] = useState<Draft['mode']>(draft?.mode);
  const [picker, pick] = useState(false);
  const [showInfo, info] = useState(false);
  const log = useRef<HTMLDivElement>(null),
    input = useRef<HTMLTextAreaElement>(null);
  const owner = r.owner === device,
    group = r.group,
    locked = !!r.ended || !!r.leaving || !!r.blocked.length;
  // Keep the preview until a snapshot includes the local write, even on a slow poll.
  type Preview = { action: Event; key: string; revision?: number };
  const [previews, preview] = useState<Preview[]>([]);
  const pending = previews.filter(
    (item) =>
      item.revision === undefined ||
      (item.revision > revision &&
        !r.drafts.some((q) => q.key === item.key) &&
        !r.posts.some((p) => p.key === item.key)),
  );
  const post = (action: Event) =>
    run(async (api) => {
      const item = { action, key: 'saving' };
      preview([...pending, item]);
      try {
        const result = await api.event(group, action, r.people);
        preview([...pending, { action, ...result }]);
      } catch (error) {
        preview(pending);
        throw error;
      }
    });
  const queued = [
    ...r.drafts.map((q) => ({ ...q, saving: false })),
    ...pending.map((q) => ({ ...q, changed: false, saving: q.revision === undefined })),
  ];
  const savingText = pending.some((q) => q.revision === undefined && 'text' in q.action);
  const inline = new Map<string, (typeof queued)[number]>();
  const outbox = queued.filter((q) => {
    const a = q.action;
    if (
      q.changed ||
      !('target' in a) ||
      !r.posts.some((p) => p.key === a.target && !p.deleted && !p.missing)
    )
      return true;
    inline.set(a.target, q);
    return false;
  });
  function progress(q: (typeof queued)[number]) {
    const a = q.action;
    return (
      <small role="status" className="progressLabel" data-testid={q.saving ? 'sending' : 'queued'}>
        {a.kind === 'reaction'
          ? (a.emoji || t('Снятие реакции', 'Removing reaction')) + ' '
          : a.kind === 'delete'
            ? t('Удаление · ', 'Deleting · ')
            : a.kind === 'edit'
              ? t('Правка · ', 'Edit · ')
              : a.kind === 'title'
                ? t('Название · ', 'Name · ')
                : ''}
        {q.saving ? t('Отправляется…', 'Sending…') : t('В очереди', 'Queued')}
      </small>
    );
  }
  const faceOf = (id: string) => (id === device ? ownFace : r.avatars?.[id]?.id);
  const author = (s: string) => {
    if (s === device) return t('Вы', 'You');
    const name = r.names?.[s]?.name;
    if (!name) return short(s);
    return (
      <bdi>
        {name}
        {r.members.some((v) => v !== s && r.names?.[v]?.name === name) ? ' · ' + short(s) : ''}
      </bdi>
    );
  };
  const label = t('Сообщение', 'Message');
  const focus = () => input.current?.focus();
  const tooLong = new TextEncoder().encode(text).length > 4096;
  const disabled = busy || locked || !text.trim() || tooLong;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const firstRender = useRef(true);
  useLayoutEffect(() => {
    const el = log.current;
    // The parent renders the list before this panel's unmount cleanup.
    const current = {
      text,
      started,
      mode,
      scroll: el?.scrollTop ?? 0,
      typingSent: !!text.trim() && !!drafts.get(group)?.typingSent,
    };
    drafts.set(group, current);
    return () => {
      current.scroll = el?.scrollTop ?? 0;
    };
  }, [group, drafts, text, started, mode]);
  useEffect(() => {
    const api = worker.current?.api;
    if (!api?.selectRoom || locked || offline) return;
    void api.selectRoom(group, r.epoch).catch(() => undefined);
    return () => {
      clearTimeout(timer.current);
      timer.current = undefined;
      void api.selectRoom('', '').catch(() => undefined);
    };
  }, [worker, group, r.epoch, locked, offline]);
  function stroke(value: string) {
    if (!value.trim() || !typing || offline || document.hidden) {
      clearTimeout(timer.current);
      timer.current = undefined;
      return;
    }
    if (timer.current !== undefined || drafts.get(group)?.typingSent) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      const current = drafts.get(group);
      if (
        current &&
        !current.typingSent &&
        !document.hidden &&
        navigator.onLine &&
        input.current?.value.trim() &&
        document.activeElement === input.current
      ) {
        current.typingSent = true;
        void worker.current?.api.typing(group, r.epoch).catch(() => undefined);
      }
    }, 400);
  }
  const visible =
    !offline && !locked && activity?.group === group && activity.epoch === r.epoch
      ? activity
      : undefined;
  const peer = (id: string) => id !== device && r.members.includes(id);
  const writers = visible?.typing.filter(peer) ?? [];
  const connected = visible?.online.filter(peer) ?? [];
  const signature = r.posts.map((p) => p.key).join() + '|' + outbox.map((q) => q.key).join();
  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = firstRender.current && draft ? draft.scroll : el.scrollHeight;
    firstRender.current = false;
  }, [signature, draft]);
  useEffect(() => {
    const el = log.current;
    if (covered || !el || !window.IntersectionObserver) return;
    const visible = new Set<string>();
    const report = () => {
      if (
        document.querySelector('dialog[open]') ||
        !document.hasFocus() ||
        document.visibilityState !== 'visible' ||
        !visible.size
      )
        return;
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
  }, [worker, group, reads, signature, covered]);
  function finishMode(sent: boolean) {
    if (mode?.kind === 'edit') {
      const previous = mode.previous;
      set(previous.text);
      remember(previous.started);
      choose(previous.reply ? { kind: 'reply', key: previous.reply } : undefined);
    } else {
      choose(undefined);
      if (sent) {
        set('');
        remember('');
      }
    }
    focus();
  }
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
    const submitted = drafts.get(group);
    if (
      await post(
        mode?.kind === 'edit'
          ? { kind: 'edit', target: mode.key, text }
          : { kind: 'text', text, reply: mode?.key },
      )
    ) {
      if (drafts.get(group) !== submitted) return;
      drafts.delete(group);
      stroke('');
      finishMode(true);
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
      <div className="chatHeading">
        <button
          type="button"
          className="textButton back"
          aria-label={t('Все чаты', 'All chats')}
          onClick={back}
        >
          <Icon name="back" />
        </button>
        <Avatar
          face={faceOf(r.members.find(peer) ?? group)}
          group={!!r.owner}
          id={r.owner ? group : (r.members.find(peer) ?? group)}
        />
        <div className="headingText">
          <h2 id="roomTitle">
            {r.owner && (r.ended || r.leaving) ? (
              <bdi>{r.title || short(group)}</bdi>
            ) : (
              <button
                type="button"
                className="textButton infoButton"
                aria-expanded={showInfo}
                aria-controls="chatInfo"
                onClick={() => info(!showInfo)}
              >
                <bdi>{r.title || short(group)}</bdi>
                <span aria-hidden="true">⌄</span>
              </button>
            )}
          </h2>
          {r.owner && (
            <small>
              {r.members.length} {t('уч.', 'members')} ·{' '}
            </small>
          )}
          {writers.length > 0 ? (
            <p role="status">
              {writers.slice(0, 2).map((w, n) => (
                <span key={w}>
                  {n ? ', ' : ''}
                  {author(w)}
                </span>
              ))}
              {writers.length > 2 ? ' +' + String(writers.length - 2) : ''}{' '}
              {writers.length === 1 ? t('печатает…', 'is typing…') : t('печатают…', 'are typing…')}
            </p>
          ) : connected.length > 0 ? (
            <p role="status">
              {t('В сети', 'Online')} · {connected.length}
            </p>
          ) : (
            <small>
              {offline
                ? t('Нет сети', 'Offline')
                : t('Сквозное шифрование', 'End-to-end encrypted')}
            </small>
          )}
        </div>{' '}
        <button
          type="button"
          className="textButton"
          aria-label={t('Обновить', 'Refresh')}
          title={t('Обновить', 'Refresh')}
          onClick={() => {
            reload();
            void run((api) => api.rooms(true, true));
          }}
        >
          <Icon name="refresh" />
        </button>
        {settingsButton}
      </div>
      {notice}
      {offline && (
        <p className="offlineNotice" role="status">
          {t(
            'Нет сети. После сохранения сообщения попадут в очередь на этом устройстве.',
            'Offline. Messages will be queued on this device once saved.',
          )}
        </p>
      )}
      {!r.owner && (
        <section hidden={!showInfo} id="chatInfo" className="membership">
          <h3>{t('Идентификаторы', 'Identifiers')}</h3>
          <strong>{t('ID устройства собеседника', 'Contact’s device ID')}</strong>
          <code>{r.members.find(peer)}</code>
          <strong>{t('ID чата', 'Chat ID')}</strong>
          <code data-testid="group">{group}</code>
        </section>
      )}
      {r.ended ? (
        <p>{t('Архив переписки', 'Archived conversation')}</p>
      ) : r.leaving ? (
        <p>{t('Запрос ещё не отправлен', 'Request not sent yet')}</p>
      ) : (
        r.owner && (
          <section hidden={!showInfo} id="chatInfo" className="membership">
            <div className="profilePreview">
              <Avatar id={group} group />
              <h3>
                {t('Участники', 'Members')} · {r.members.length}/10
              </h3>
            </div>
            <code>{group}</code>
            {r.members.map((m) => (
              <div key={m} className="person">
                <Avatar id={m} face={faceOf(m)} />
                {author(m)} · {m === r.owner ? t('Владелец', 'Owner') : t('Участник', 'Member')}
                <code>{m}</code>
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
          </section>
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
      <div className="messages" role="log" aria-labelledby="roomTitle" tabIndex={0} ref={log}>
        {!r.posts.length && !outbox.length && (
          <p>{t('Здесь начнётся ваша переписка', 'Start your conversation')}</p>
        )}
        {r.posts.map((p, index) => {
          const date = p.composedAt ? new Date(p.composedAt) : undefined;
          const previous = r.posts[index - 1]?.composedAt;
          const startDay =
            date &&
            Number.isFinite(date.getTime()) &&
            (!previous || new Date(previous).toDateString() !== date.toDateString());
          const mine = p.author === device,
            original = r.posts.find((o) => o.key === p.reply);
          const change = inline.get(p.key);
          const adjacent = (other: typeof p | undefined) =>
            !!other &&
            other.author === p.author &&
            !!other.composedAt &&
            !!p.composedAt &&
            Math.abs(other.composedAt - p.composedAt) < 300000 &&
            new Date(other.composedAt).toDateString() === date?.toDateString();
          const unavailable = t('Сообщение недоступно', 'Message unavailable');
          return (
            <Fragment key={p.key}>
              {startDay && (
                <span className="day">
                  {date.toDateString() === new Date().toDateString()
                    ? t('Сегодня', 'Today')
                    : date.toLocaleDateString(lang, {
                        day: 'numeric',
                        month: 'long',
                        year: 'numeric',
                      })}
                </span>
              )}
              <div
                id={p.key}
                tabIndex={-1}
                data-follow={adjacent(r.posts[index - 1]) || undefined}
                data-more={adjacent(r.posts[index + 1]) || undefined}
                data-direct={!r.owner || undefined}
                data-incoming={!mine || undefined}
                data-testid="bubble"
                className={mine ? 'mine' : 'theirs'}
              >
                <Avatar id={p.author} face={faceOf(p.author)} />
                <small className="postBy">
                  {author(p.author)}
                  <span className="feedTime">
                    <MessageTime value={p.composedAt} lang={lang} />
                  </span>
                </small>
                {p.reply && (
                  <button
                    type="button"
                    className="quote"
                    onClick={() => document.getElementById(p.reply ?? '')?.focus()}
                  >
                    {original && !original.deleted && !original.missing ? (
                      <>
                        <strong>{author(original.author)}</strong>
                        <bdi>{original.text.slice(0, 96)}</bdi>
                      </>
                    ) : (
                      unavailable
                    )}
                  </button>
                )}
                {p.deleted ? (
                  t('Сообщение удалено', 'Message deleted')
                ) : p.missing ? (
                  unavailable
                ) : (
                  <>
                    <span className="bodyText" dir="auto">
                      {p.text}
                    </span>
                    {change && progress(change)}
                    {Object.keys(p.reactions).length > 0 && (
                      <span className="reactions">
                        {Object.entries(p.reactions).map(([v, emoji]) => (
                          <small className="reaction" data-self={v === device} key={v}>
                            {emoji} {author(v)}
                          </small>
                        ))}
                      </span>
                    )}
                    <div className="postTools">
                      {p.edited && t('изменено', 'edited')}{' '}
                      <span className="bubbleTime">
                        <MessageTime value={p.composedAt} lang={lang} />
                      </span>
                      {!locked && (
                        <details
                          onToggle={revealDetails}
                          onClick={(e) => {
                            if (!(e.target instanceof HTMLButtonElement)) return;
                            if (e.currentTarget.contains(document.activeElement)) {
                              e.currentTarget.querySelector('summary')?.focus();
                            }
                            e.currentTarget.open = false;
                          }}
                        >
                          <summary
                            aria-label={t('Действия', 'Actions')}
                            title={t('Действия', 'Actions')}
                          >
                            <svg
                              aria-hidden="true"
                              width="16"
                              height="16"
                              viewBox="0 0 16 16"
                              fill="currentColor"
                            >
                              {[3, 8, 13].map((x) => (
                                <circle key={x} cx={x} cy="8" r="1.45" />
                              ))}
                            </svg>
                          </summary>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              if (mode?.kind === 'edit') {
                                set(mode.previous.text);
                                remember(mode.previous.started);
                              }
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
                                disabled={busy}
                                onClick={() => {
                                  choose({
                                    kind: 'edit',
                                    key: p.key,
                                    previous:
                                      mode?.kind === 'edit'
                                        ? mode.previous
                                        : { text, started, ...(mode ? { reply: mode.key } : {}) },
                                  });
                                  set(p.text);
                                  remember(r.people);
                                  focus();
                                }}
                              >
                                {t('Изменить', 'Edit')}
                              </button>
                              <button
                                type="button"
                                disabled={busy}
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
                                disabled={busy}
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
                        <Receipts
                          lang={lang}
                          total={p.audience.length - 1}
                          delivered={p.delivered}
                          read={p.read}
                        />
                      )}
                    </div>
                  </>
                )}
              </div>
            </Fragment>
          );
        })}
        {outbox.map((q) => (
          <div key={q.key} className="mine outgoing">
            {'text' in q.action && (
              <span dir="auto" className="bodyText">
                {q.action.text}
              </span>
            )}
            {progress(q)}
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
              className="replyPreview"
              aria-label={
                mode.kind === 'edit'
                  ? t('Отменить правку', 'Cancel edit')
                  : t('Отменить ответ', 'Cancel reply')
              }
              disabled={busy}
              onClick={() => finishMode(false)}
            >
              <strong>{mode.kind === 'edit' ? t('Правка', 'Edit') : t('Ответ', 'Reply')}</strong>
              <bdi>
                {r.posts
                  .find((p) => p.key === mode.key && !p.deleted && !p.missing)
                  ?.text.slice(0, 96)}
              </bdi>{' '}
              ×
            </button>
          )}
          <div
            className="composer"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                pick(false);
                focus();
              }
            }}
          >
            {picker && (
              <div className="picker">
                {['☕', '🥐', '❤️', '👍', '😊'].map((emoji) => (
                  <button
                    type="button"
                    key={emoji}
                    onClick={() => {
                      const el = input.current;
                      if (!el) return;
                      const pos = el.selectionStart;
                      const next = text.slice(0, pos) + emoji + text.slice(el.selectionEnd);
                      if (!text) remember(r.people);
                      set(next);
                      stroke(next);
                      pick(false);
                      focus();
                      requestAnimationFrame(() =>
                        el.setSelectionRange(pos + emoji.length, pos + emoji.length),
                      );
                    }}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            )}
            <div className="write">
              <textarea
                rows={1}
                ref={input}
                aria-label={label}
                placeholder={label + '…'}
                value={savingText ? '' : text}
                readOnly={busy}
                onChange={(e) => {
                  stroke(e.target.value);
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

              <button
                type="button"
                className="textButton"
                aria-label={t('Эмодзи', 'Emoji')}
                aria-expanded={picker}
                disabled={busy}
                onClick={() => pick(!picker)}
              >
                <Icon name="smile" />
              </button>
            </div>
            <button
              type="button"
              className="primary"
              data-testid="send"
              disabled={disabled}
              onClick={() => void submit()}
            >
              <span className="sendTitle">{t('Отправить', 'Send')}</span>
              <Icon name="send" />
            </button>
          </div>
          {tooLong && <p role="alert">{t('Больше 4096 байт', 'Over 4096 bytes')}</p>}
        </>
      )}
    </section>
  );
}
