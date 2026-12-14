import { Chats } from './Chats';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  startCryptoWorker,
  type AuthConfig,
  type AuthView,
  type CryptoWorker,
} from '@coffeechat/crypto';
import { copy } from './authCopy';
import { Coffee } from './Coffee';
import './sign-in.css';

type View = AuthView | { step: 'pin' | 'loading' };
type Issue = keyof typeof copy.ru.errors;
const backgroundLimit = 15 * 60 * 1000;
const lockEvent = 'coffeechat:lock';

export function SignIn({ config }: { config: AuthConfig }) {
  const [lang, setLang] = useState<'ru' | 'en'>(() =>
    localStorage.getItem('language') === 'en' ? 'en' : 'ru',
  );
  const t = copy[lang];
  const [view, setView] = useState<View>({ step: 'loading' });
  const [issue, setIssue] = useState<Issue | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [invite, setInvite] = useState('');
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [now, setNow] = useState(Date.now);
  const worker = useRef<CryptoWorker | null>(null);
  const running = useRef(false);
  const step = view.step;
  const retryAt = 'retryAt' in view ? view.retryAt : 0;
  const wait = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const number = step === 'invite' ? 1 : step === 'pin' ? 2 : step === 'pending' ? 3 : 0;
  const [title, description] = t[step];

  useEffect(() => {
    document.documentElement.lang = lang;
    localStorage.setItem('language', lang);
  }, [lang]);
  useEffect(() => {
    if (!retryAt || Date.now() >= retryAt) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= retryAt) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [retryAt]);

  function lock() {
    const w = worker.current;
    if (!w) return;
    worker.current = null;
    setView({ step: 'loading' });
    setInvite('');
    setPin('');
    setAgain('');
    const timer = setTimeout(() => {
      w.terminate();
      location.reload();
    }, 3000);
    void w.api
      .lock()
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer);
        w.terminate();
        location.reload();
      });
  }

  function lockAll() {
    // В соседних вкладках свой воркер и отдельная серверная сессия.
    try {
      localStorage.setItem(lockEvent, String(Date.now()));
    } finally {
      lock();
    }
  }

  useEffect(() => {
    const w = startCryptoWorker();
    worker.current = w;
    const startup = setTimeout(() => setIssue('storage'), 10000);
    void w.api
      .initialize(config)
      .then((v) => {
        if (worker.current === w) setView(v);
      })
      .catch(() => setIssue('storage'))
      .finally(() => clearTimeout(startup));
    let hidden = document.hidden ? Date.now() : 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function visibility() {
      clearTimeout(timer);
      if (document.hidden) {
        hidden = Date.now();
        timer = setTimeout(lock, backgroundLimit);
      } else if (hidden && Date.now() - hidden >= backgroundLimit) lock();
    }
    function exit() {
      void w.api.lock().catch(() => undefined);
    }
    function onStorage(event: StorageEvent) {
      if (event.key === lockEvent) lock();
    }
    function restore(e: PageTransitionEvent) {
      if (e.persisted) location.reload();
    }
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', exit);
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', restore);
    return () => {
      clearTimeout(startup);
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', exit);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', restore);
      worker.current = null;
      w.terminate();
    };
  }, [config]);

  async function refresh() {
    const w = worker.current;
    if (!w || running.current) return;
    running.current = true;
    try {
      const next = await w.api.refresh();
      if (next && worker.current === w) {
        setView(next);
        if (next.step !== 'pending') setIssue(null);
      }
    } catch {
      if (worker.current === w) setView({ step: 'offline' });
    } finally {
      running.current = false;
    }
  }
  useEffect(() => {
    if (step === 'pending') {
      const id = setInterval(() => {
        if (!document.hidden) void refresh();
      }, 6000);
      return () => clearInterval(id);
    }
    const w = worker.current;
    if (step !== 'connected' || !w) return;
    let stopped = false;
    let waiting = false;
    const watch = async () => {
      if (waiting || document.hidden || !navigator.onLine) return;
      waiting = true;
      try {
        await w.api.waitForRefresh();
        if (stopped || worker.current !== w || document.hidden || !navigator.onLine) return;
        await refresh();
      } catch {
        if (!stopped && worker.current === w) setView({ step: 'offline' });
        return;
      } finally {
        waiting = false;
      }
      if (!stopped && worker.current === w) void watch();
    };
    const online = () => {
      void w.api.networkRestored().catch(() => undefined);
      void watch();
    };
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', watch);
    void watch();
    return () => {
      stopped = true;
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', watch);
    };
  }, [step]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const w = worker.current;
    if (!w || running.current || busy || wait) return;
    setIssue(null);
    if (step === 'pending' || step === 'offline') {
      setBusy(true);
      await refresh();
      setBusy(false);
      return;
    }
    if (step === 'pin' && pin !== again) {
      setIssue('mismatch');
      return;
    }
    setBusy(true);
    running.current = true;
    // Очищаем поля до ожидания сетевых запросов.
    setPin('');
    setAgain('');
    try {
      let next: View;
      if (step === 'invite') {
        await w.api.validateInvite(invite);
        next = { step: 'pin' };
      } else if (step === 'pin') {
        next = await w.api.enroll(invite, pin);
        setInvite('');
      } else if (step === 'locked') {
        next = await w.api.unlock(pin);
        if (next.step === 'locked') {
          setNow(Date.now());
          setIssue('pin');
        }
      } else if (step === 'expired') {
        await w.api.forgetExpired();
        location.reload();
        return;
      } else {
        lockAll();
        return;
      }
      if (worker.current === w) setView(next);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'offline';
      if (reason === 'invite') setView({ step: 'invite', retryAt: 0 });
      setIssue(Object.hasOwn(t.errors, reason) ? (reason as Issue) : 'offline');
    } finally {
      setBusy(false);
      running.current = false;
    }
  }
  const button = {
    invite: t.next,
    pin: t.create,
    locked: t.enter,
    pending: t.refresh,
    expired: t.again,
    offline: t.retry,
    connected: t.lock,
    invalid: t.lock,
    disabled: '',
    loading: '',
  }[step];
  const input = {
    type: 'password',
    inputMode: 'numeric',
    pattern: '[0-9]{6}',
    minLength: 6,
    maxLength: 6,
    required: true,
    disabled: busy || wait > 0,
  } as const;
  return (
    <main className="entry">
      <header>
        <span className="wordmark">
          <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
            <path
              fill="currentColor"
              d="M2 5h20v7h3a6 6 0 0 1 0 12h-6q-4 3-10 1l-6 4 1-8Q2 18 2 14zm20 10-1 6h4a3 3 0 0 0 0-6Z"
            />
            <path stroke="#fff4dd" strokeWidth="2" d="M7 11h10M7 16h6" />
          </svg>
          CoffeeChat
        </span>
        <button className="language" onClick={() => setLang(lang === 'ru' ? 'en' : 'ru')}>
          {lang === 'ru' ? 'EN' : 'RU'}
        </button>
      </header>
      <section className="panel">
        <aside>
          <Coffee />
          <p>{t.tagline}</p>
        </aside>
        <form onSubmit={submit} key={step}>
          {number > 0 && (
            <div className="progress">
              {t.step} {number} {t.of} 3{' '}
              <span>
                {[1, 2, 3].map((n) => (
                  <i key={n} className={n <= number ? 'done' : ''} />
                ))}
              </span>
            </div>
          )}
          <h1 aria-live="polite">{title}</h1>
          <p>{description}</p>
          {step === 'invite' && (
            <label>
              {t.invitation}
              <textarea
                value={invite}
                required
                maxLength={1024}
                rows={3}
                disabled={busy}
                placeholder={t.placeholder}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setInvite(e.target.value)}
              />
            </label>
          )}
          {(step === 'pin' || step === 'locked') && (
            <label>
              PIN
              <input
                {...input}
                value={pin}
                autoComplete="off"
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
              />
            </label>
          )}
          {step === 'pin' && (
            <label>
              {t.confirm}
              <input
                {...input}
                value={again}
                autoComplete="off"
                onChange={(e) => setAgain(e.target.value.replace(/\D/g, ''))}
              />
            </label>
          )}
          {view.step === 'pending' && (
            <>
              <strong>{t.fingerprint}</strong>
              <code>{view.fingerprint}</code>
              <button
                type="button"
                className="primary"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(view.binding);
                    setCopied(true);
                  } catch {
                    setIssue('clipboard');
                  }
                }}
              >
                {copied ? t.copied : t.copy}
              </button>
              {issue === 'clipboard' && (
                <textarea readOnly value={view.binding} aria-label={t.copy} />
              )}
            </>
          )}
          {view.step === 'connected' && (
            <>
              <strong>{t.device}</strong>
              <code data-testid="device">{view.device}</code>
              <Chats worker={worker} lang={lang} device={view.device} />
            </>
          )}
          {issue && <p role="alert">{t.errors[issue]}</p>}
          {button && (
            <button
              className={step === 'pending' ? 'textButton' : 'primary'}
              disabled={busy || wait > 0 || (step === 'invite' && !invite.trim())}
            >
              {busy ? t.working : wait ? t.wait + ' ' + wait + ' ' + t.seconds : button}
              {!busy && number > 0 && step !== 'pending' && <span aria-hidden="true"> →</span>}
            </button>
          )}
          {step === 'pin' && (
            <button
              className="textButton"
              type="button"
              disabled={busy}
              onClick={() => {
                setPin('');
                setAgain('');
                setIssue(null);
                setView({ step: 'invite', retryAt: 0 });
              }}
            >
              {t.back}
            </button>
          )}
          {['offline', 'pending'].includes(step) && (
            <button type="button" className="textButton" onClick={lockAll}>
              {t.lock}
            </button>
          )}
        </form>
      </section>
      <footer>
        <span>
          <svg
            width="15"
            height="16"
            viewBox="0 0 16 18"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            aria-hidden="true"
          >
            <rect x="2" y="8" width="12" height="9" rx="2" />
            <path d="M5 8V5a3 3 0 016 0v3M8 11v3" />
          </svg>
          {t.privacy}
        </span>
        <a href="?status">{t.status} ↗</a>
      </footer>
    </main>
  );
}
