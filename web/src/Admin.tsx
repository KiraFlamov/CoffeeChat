import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Coffee } from './Coffee';
import { AccessDenied, pair, request, sign, type Config, type Row } from './adminApi';
import './admin.css';

const tabs = [
  'Обзор',
  'Заявки',
  'Приглашения',
  'Пользователи',
  'Устройства',
  'Безопасность',
  'Система',
];
const icons = [
  'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  'M4 5h16v14H4z M4 13h5l1 2h4l1-2h5',
  'M3 6h18v13H3z M3 7l9 7 9-7',
  'M16 21v-2a6 6 0 0 0-12 0v2 M14 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M18 5v6m-3-3h6',
  'M6 2h12v20H6z M11 18h2',
  'M12 2l8 3v6q0 7-8 11-8-4-8-11V5z M9 12l2 2 4-5',
  'M2 12h5l3-8 4 16 3-8h5',
];
const verbs: Record<string, string> = {
  approve: 'Одобрить',
  reject: 'Отклонить',
  invite: 'Создать приглашение',
  block: 'Заблокировать',
  restore: 'Разблокировать',
  remove: 'Удалить учётную запись',
  end: 'Завершить сеанс',
  cancel: 'Отозвать приглашение',
  grant: 'Добавить Passkey',
  revoke: 'Отозвать Passkey',
  retire: 'Отозвать Passkey',
  login: 'Войти',
};
const short = (s: string) => (s.length > 16 ? s.slice(0, 8) + '…' + s.slice(-5) : s);
const date = (s: string) =>
  new Date(s).toLocaleString('ru', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
type Session = { credential: string; ID: string; Token: string };
type Change = { action: string; row: Row };

export default function Admin({ config }: { config: Config }) {
  const [session, setSession] = useState<Session>();
  const [rows, setRows] = useState<Row[]>([]);
  const [limited, setLimited] = useState(false);
  const [tab, setTab] = useState(0);
  const [search, setSearch] = useState('');
  const [invite, setInvite] = useState('');
  const [hours, setHours] = useState('24');
  const [link, setLink] = useState<Awaited<ReturnType<typeof pair>>>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [change, setChange] = useState<Change>();
  const [confirm, setConfirm] = useState('');
  const [updated, setUpdated] = useState('');
  const [notify, setNotify] = useState(false);
  const epoch = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef(Date.now());
  const pending = useRef<string[]>([]);
  const list = (...kinds: string[]) => rows.filter((r) => kinds.includes(r.Kind));
  const requests = list('enrollment');
  const users = list('device', 'blocked');
  const sessions = list('session');
  const enabled = list('device');
  const grants = list('delegate');
  const invites = list('invite');
  function lock() {
    epoch.current++;
    if (session)
      void request(config, { Action: 'logout', Token: session.Token }).catch(() => undefined);
    setSession(undefined);
    setRows([]);
    setInvite('');
    setChange(undefined);
    setLink(undefined);
    setTab(0);
    setSearch('');
    setNote('');
    setBusy(false);
    setNotify(false);
    setConfirm('');
    dialog.current?.close();
    pending.current = [];
  }
  async function run(fn: (id: number) => Promise<void>) {
    const id = epoch.current;
    setBusy(true);
    setNote('');
    try {
      await fn(id);
    } catch (e) {
      if (epoch.current !== id) return;
      if (e instanceof AccessDenied && session) lock();
      setNote(
        e instanceof DOMException
          ? 'Подтверждение отменено или недоступно.'
          : e instanceof Error
            ? e.message
            : 'Не удалось выполнить операцию.',
      );
    } finally {
      if (epoch.current === id) setBusy(false);
    }
  }
  async function refresh(s: Session, id: number) {
    const result = await request(config, { Action: 'list', Token: s.Token });
    if (id !== epoch.current) return;
    const next = result.Rows.filter((r) => r.Kind === 'enrollment').map((r) => r.ID);
    if (notify && next.some((v) => !pending.current.includes(v))) {
      void navigator.serviceWorker.ready
        .then((reg) => reg.showNotification('CoffeeChat', { body: 'Новая заявка на вход' }))
        .catch(() => undefined);
    }
    pending.current = next;
    setRows(result.Rows);
    setLimited(result.Limited);
    setUpdated(new Date().toLocaleTimeString('ru'));
  }
  useEffect(() => {
    document.title = 'CoffeeChat · Управление';
    const manifest = document.createElement('link');
    manifest.rel = 'manifest';
    manifest.href = '/admin.webmanifest';
    document.head.append(manifest);
    if ('serviceWorker' in navigator)
      void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
    return () => manifest.remove();
  }, []);
  useEffect(() => {
    if (!session) return;
    const start = Date.now();
    active.current = start;
    const touch = () => {
      active.current = Date.now();
    };
    const check = () => {
      if (Date.now() - active.current >= 180000 || Date.now() - start >= 590000) lock();
    };
    const timer = setInterval(check, 1000);
    window.addEventListener('pointerdown', touch);
    window.addEventListener('keydown', touch);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', touch);
      window.removeEventListener('pageshow', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [session]);
  useEffect(() => {
    if (!session || busy || change) return;
    const timer = setInterval(() => {
      if (!document.hidden) void run((id) => refresh(session, id));
    }, 45000);
    return () => clearInterval(timer);
  }, [session, busy, change, notify]);
  useEffect(() => {
    if (change) dialog.current?.showModal();
  }, [change]);
  function navigate(n: number) {
    setTab(n);
    setSearch('');
    setNote('');
    setInvite('');
  }
  function ask(action: string, row: Row) {
    setConfirm('');
    setNote('');
    setChange({ action, row });
  }
  async function mutate(action: string, target: string, id: number, enrollment = '') {
    if (!session) return;
    const result = await sign(config, action, target, enrollment, session.credential);
    if (id !== epoch.current) return;
    setChange(undefined);
    if (result.Invite) setInvite(result.Invite);
    setNote('Готово');
    await refresh(session, id);
  }
  const copy = (s: string) =>
    void run(async () => {
      await navigator.clipboard.writeText(s);
      setNote('Скопировано');
    });
  const message = note && (
    <p className="notice" role="status">
      {note}
    </p>
  );
  const brand = (
    <div className="admin-brand">
      <span>☕</span> CoffeeChat <small>Admin</small>
    </div>
  );
  const supported = window.isSecureContext && !!window.PublicKeyCredential && !!config.adminKey;
  if (!session)
    return (
      <main className="adm gate">
        <section>
          {brand}
          <Coffee />
          <h1>Панель управления</h1>
          <p>Подтвердите вход ключом доступа на телефоне или компьютере.</p>
          {supported ? (
            <>
              <button
                disabled={busy}
                className="solid"
                onClick={() =>
                  void run(async (id) => {
                    const s = await sign(config, 'login');
                    if (id !== epoch.current) return;
                    await refresh(s, id);
                    if (id === epoch.current)
                      setSession({ credential: s.credential, ID: s.ID, Token: s.Token });
                  })
                }
              >
                Войти с Passkey
              </button>
              <details>
                <summary>Подключить новый Passkey</summary>
                <p>
                  Создайте ключ на этом устройстве. Для первого входа владельцу нужно подписать
                  публичную заявку на ПК.
                </p>
                <button disabled={busy} onClick={() => void run(async () => setLink(await pair()))}>
                  Создать ключ доступа
                </button>
                {link && (
                  <>
                    <p>Сверьте этот отпечаток на ПК</p>
                    <code>{link.fp}</code>
                    <textarea readOnly value={link.code} aria-label="Заявка Passkey" />
                    <button onClick={() => copy(link.code)}>Скопировать заявку Passkey</button>
                    <p>
                      Сохраните заявку для отзыва. Запустите на ПК deploy/admin-passkey.cmd для
                      выбранного стенда и вернитесь к кнопке входа.
                    </p>
                  </>
                )}
              </details>
            </>
          ) : (
            <p role="alert">Нужен HTTPS, настроенный ключ стенда и браузер с поддержкой Passkey.</p>
          )}
          {message}
          <a href="/">Вернуться в чат</a>
        </section>
      </main>
    );
  const ledger = list('admin-log').sort((a, b) => b.At.localeCompare(a.At));
  const card = (r: Row) => {
    const blocked = r.Kind === 'blocked';
    return (
      <article key={r.Kind + r.ID}>
        <div>
          <h3>
            {r.Kind === 'enrollment'
              ? 'Заявка ' + short(r.ID)
              : r.Kind === 'invite'
                ? 'Приглашение ' + short(r.Detail)
                : r.Kind === 'delegate'
                  ? 'Passkey ' + short(r.ID)
                  : r.Kind === 'session'
                    ? 'Сеанс ' + short(r.ID)
                    : 'Пользователь ' + short(r.Detail)}
          </h3>
          {r.Kind === 'enrollment' && (
            <>
              <p>
                Приглашение {short(r.Detail)} · до {date(r.At)}
              </p>
              <code>{r.Fingerprint}</code>
            </>
          )}
          {r.Kind === 'invite' && <p>Действует до {date(r.At)}</p>}
          {r.Kind === 'session' && (
            <p>
              Устройство {short(r.Detail)} · до {date(r.At)}
            </p>
          )}
          {(blocked || r.Kind === 'device') && (
            <>
              <p>
                {blocked ? 'Доступ заблокирован' : 'Доступ разрешён'} · Сеансов{' '}
                {sessions.filter((s) => s.Detail === r.ID).length}
              </p>
              <code>{r.ID}</code>
            </>
          )}
          {r.Kind === 'delegate' && (
            <>
              <p>{r.ID === session.ID ? 'Текущий ключ' : 'Делегированный доступ'}</p>
              <code>{r.ID}</code>
            </>
          )}
        </div>
        <div className="actions">
          {(r.Kind === 'enrollment'
            ? ['approve', 'reject']
            : r.Kind === 'invite'
              ? ['cancel']
              : r.Kind === 'session'
                ? ['end']
                : r.Kind === 'delegate'
                  ? r.ID === session.ID
                    ? []
                    : ['revoke']
                  : blocked
                    ? ['restore', 'remove']
                    : ['block']
          ).map((action) => (
            <button
              key={action}
              disabled={busy}
              className={action === 'approve' ? 'solid' : action === 'restore' ? '' : 'warn'}
              onClick={() => ask(action, r)}
            >
              {verbs[action]}
            </button>
          ))}
        </div>
      </article>
    );
  };
  const group = (items: Row[], empty: string) =>
    items.length ? items.map(card) : <p className="empty">{empty}</p>;
  return (
    <div className="adm board">
      <aside>
        {brand}
        <nav>
          {tabs.map((name, i) => (
            <button
              key={name}
              aria-current={tab === i ? 'page' : undefined}
              onClick={() => navigate(i)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d={icons[i]} />
              </svg>
              {name}
              {i === 1 && requests.length > 0 && <b>{requests.length}</b>}
            </button>
          ))}
        </nav>
        <button onClick={lock}>Выйти</button>
      </aside>
      <main>
        <header>
          <div>
            <small>COFFEECHAT / ADMIN</small>
            <h1>{tabs[tab]}</h1>
          </div>
          <button disabled={busy} onClick={() => void run((id) => refresh(session, id))}>
            {busy ? 'Подождите…' : 'Обновить'}
          </button>
        </header>
        <p>
          Обновлено в {updated} · {location.hostname}
        </p>
        {message}
        {limited && (
          <p role="alert">Показана только часть записей. Лимит выборки — 200 на категорию.</p>
        )}
        {tab === 0 && (
          <>
            <div className="metrics">
              {[requests.length, invites.length, users.length, sessions.length].map((n, i) => (
                <button key={i} onClick={() => navigate(i + 1)}>
                  <strong>{n}</strong>
                  {['Заявки', 'Приглашения', 'Пользователи', 'Сеансы'][i]}
                </button>
              ))}
            </div>
            <div className="feature">
              <div>
                <h2>Пригласить в чат</h2>
                <p>Одно приглашение для одного устройства</p>
                <button onClick={() => navigate(2)}>Создать приглашение</button>
              </div>
              <Coffee />
            </div>
            <h2>Ожидают одобрения</h2>
            {group(requests, 'Новых заявок нет')}
          </>
        )}
        {tab === 1 && group(requests, 'Нет заявок на рассмотрении')}
        {tab === 2 && (
          <>
            <section>
              <h2>Новое приглашение</h2>
              <div className="actions">
                <select
                  value={hours}
                  onChange={(e) => setHours(e.target.value)}
                  aria-label="Срок действия"
                >
                  <option value="24">24 часа</option>
                  <option value="1">1 час</option>
                </select>
                <button
                  disabled={busy}
                  className="solid"
                  onClick={() => void run((id) => mutate('invite', hours, id))}
                >
                  Создать приглашение
                </button>
              </div>
              {invite && (
                <div className="ticket">
                  <QRCodeSVG value={invite} size={192} marginSize={4} />
                  <div>
                    <p>Сохраните сейчас. После закрытия секрет больше не показывается.</p>
                    <textarea value={invite} readOnly aria-label="Приглашение" />
                    <button onClick={() => copy(invite)}>Скопировать приглашение</button>{' '}
                    <button onClick={() => setInvite('')}>Скрыть</button>
                  </div>
                </div>
              )}
            </section>
            <h2>Действующие</h2>
            {group(invites, 'Активных приглашений нет')}
          </>
        )}
        {tab === 3 && (
          <>
            <input
              type="search"
              placeholder="Поиск по ID пользователя или устройства"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {group(
              users.filter((r) => (r.Detail + ' ' + r.ID).includes(search.trim().toLowerCase())),
              'Пользователи не найдены',
            )}
          </>
        )}
        {tab === 4 && (
          <>
            <h2>Действующие сеансы</h2>
            {group(sessions, 'Нет активных сеансов')}
            <h2>Устройства</h2>
            {group(users, 'Нет устройств')}
          </>
        )}
        {tab === 5 && (
          <>
            <h2>Ключи администратора</h2>
            <p>Отзыв отключит все копии синхронизированного Passkey.</p>
            {group(grants, 'Нет ключей')}
            <h2>Журнал за 30 дней</h2>
            {ledger.map((r, i) => (
              <article key={i}>
                <div>
                  <h3>
                    {verbs[r.Detail] ?? r.Detail} · {short(r.Fingerprint)}
                  </h3>
                  <p>
                    {date(r.At)} · {short(r.ID)}
                  </p>
                </div>
              </article>
            ))}
          </>
        )}
        {tab === 6 && (
          <>
            <section>
              <h2>Состояние сервиса</h2>
              <p>Последний ответ API и базы данных в {updated}</p>
              <code>{config.apiUrl}</code>
              <p>
                Разрешённых устройств {enabled.length} · Заблокировано{' '}
                {users.length - enabled.length}
              </p>
              <p>Сеанс панели действует 10 минут. Блокировка после 3 минут бездействия.</p>
            </section>
            <section>
              <h2>Уведомления</h2>
              <p>Проверять новые заявки каждые 45 секунд, пока панель открыта и видна.</p>
              <button
                onClick={() =>
                  void run(async () => {
                    if (
                      !notify &&
                      (!('Notification' in window) ||
                        !('serviceWorker' in navigator) ||
                        (await Notification.requestPermission()) !== 'granted')
                    )
                      throw Error(
                        'Уведомления недоступны. На iPhone установите панель на экран «Домой».',
                      );
                    setNotify(!notify);
                  })
                }
              >
                {notify ? 'Отключить' : 'Включить уведомления'}
              </button>
            </section>
          </>
        )}
      </main>
      {change && (
        <dialog ref={dialog} onCancel={() => setChange(undefined)}>
          <h2>{verbs[change.action]}?</h2>
          <code>
            {change.row.Kind === 'invite'
              ? change.row.Detail
              : change.row.Fingerprint || change.row.ID}
          </code>
          {change.action === 'approve' && (
            <label>
              Сверьте весь отпечаток с владельцем. Введите последние 8 символов с его экрана.
              <input
                autoComplete="off"
                maxLength={8}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
              />
            </label>
          )}
          {change.action === 'remove' && (
            <p>
              Восстановить вход будет нельзя. Зашифрованные сообщения у собеседников сохранятся.
            </p>
          )}
          {message}
          <div className="actions">
            <button disabled={busy} onClick={() => setChange(undefined)}>
              Отмена
            </button>
            <button
              className="solid"
              disabled={
                busy ||
                (change.action === 'approve' &&
                  confirm.toLowerCase() !== change.row.Fingerprint.slice(-8))
              }
              onClick={() =>
                void run((id) =>
                  mutate(change.action, change.row.Fingerprint || change.row.ID, id, change.row.ID),
                )
              }
            >
              Подтвердить Passkey
            </button>
          </div>
        </dialog>
      )}
    </div>
  );
}
