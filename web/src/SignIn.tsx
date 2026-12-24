import { useMedia } from './useMedia';
import { Icon } from './Icon';
import { Install } from './Install';
import { AppearancePanel } from './AppearancePanel';
import { appearanceKey, readAppearance } from './appearance';
import type { CSSProperties } from 'react';
import { Chats } from './Chats';
import { useEffect, useRef, useState } from 'react';
import {
  startCryptoWorker,
  type AuthConfig,
  type AuthView,
  type CryptoWorker,
} from '@coffeechat/crypto';
import { copy } from './authCopy';
import { Coffee } from './Coffee';
import { applyUpdate, watchShell } from './pwa';
import './sign-in.css';
import './appearance.css';
import './workspace.css';

type View = AuthView | { step: 'pin' | 'loading' };
type Issue = keyof typeof copy.ru.errors;
const backgroundLimit = 15 * 60 * 1000;
const lockEvent = 'coffeechat:lock';

export function SignIn({ config }: { config: AuthConfig }) {
  const [lang, setLang] = useState<'ru' | 'en'>(() => {
    try {
      return localStorage.getItem('language') === 'en' ? 'en' : 'ru';
    } catch {
      return 'ru';
    }
  });
  const [languageUnsaved, setLanguageUnsaved] = useState(false);
  const lockChannel = useRef<BroadcastChannel | null>(null);
  const [look, setLook] = useState(readAppearance);
  const [lookUnsaved, fail] = useState(false);
  function changeLook(next: typeof look) {
    setLook(next);
    try {
      localStorage.setItem(appearanceKey, JSON.stringify(next));
      fail(false);
    } catch {
      fail(true);
    }
  }
  const t = copy[lang];
  const [view, setView] = useState<View>({ step: 'loading' });
  const [issue, setIssue] = useState<Issue | null>(null);
  const [busy, setBusy] = useState(false);
  const [fingerprint, setFingerprint] = useState('');
  const [copied, setCopied] = useState(false);
  const [invite, setInvite] = useState('');
  const [pin, setPin] = useState('');
  const repeatInput = useRef<HTMLInputElement>(null);
  const pinInput = useRef<HTMLInputElement>(null);
  const [again, setAgain] = useState('');
  const [now, setNow] = useState(Date.now);
  const [update, setUpdate] = useState<ServiceWorker | null>(null);
  const worker = useRef<CryptoWorker | null>(null);
  const running = useRef(false);
  const step = view.step;
  const retryAt = 'retryAt' in view ? view.retryAt : 0;
  const wait = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const canEnterPin = !busy && !wait;
  const touch = useMedia('(pointer: coarse) and (max-width: 1024px)');
  const showPad = step === 'locked' && touch;
  useEffect(() => {
    if (canEnterPin && (step === 'pin' || (step === 'locked' && !showPad)))
      pinInput.current?.focus({ preventScroll: true });
  }, [step, canEnterPin, showPad]);
  const number = step === 'invite' ? 1 : step === 'pin' ? 2 : step === 'pending' ? 3 : 0;
  const [title, description] = t[step];

  useEffect(() => {
    document.documentElement.lang = lang;
    try {
      localStorage.setItem('language', lang);
      setLanguageUnsaved(false);
    } catch {
      setLanguageUnsaved(true);
    }
  }, [lang]);
  useEffect(() => watchShell(setUpdate), []);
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
    setFingerprint('');
    setCopied(false);
    setIssue(null);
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
    } catch {
      lockChannel.current?.postMessage('lock');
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
        void w.api.background?.().catch(() => undefined);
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
    try {
      const channel = new BroadcastChannel(lockEvent);
      channel.onmessage = (event) => {
        if (event.data === 'lock') lock();
      };
      lockChannel.current = channel;
    } catch {
      /* Storage events still work in browsers without BroadcastChannel. */
    }
    window.addEventListener('pageshow', restore);
    return () => {
      clearTimeout(startup);
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', exit);
      window.removeEventListener('storage', onStorage);
      lockChannel.current?.close();
      lockChannel.current = null;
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

  function changePin(value: string) {
    if (!canEnterPin || running.current) return;
    const digits = value.replace(/\D/g, '').slice(0, 6);
    setIssue(null);
    if (step === 'locked' && digits.length === 6) void submit(digits);
    else setPin(digits);
  }

  async function submit(code = pin) {
    const w = worker.current;
    if (!w || running.current || busy || wait || step === 'connected') return;
    if (step === 'locked' && code.length !== 6) return;
    setIssue(null);
    if (step === 'pending' || step === 'offline') {
      setBusy(true);
      await refresh();
      setBusy(false);
      return;
    }
    if (step === 'pin' && pin !== again) {
      setIssue('mismatch');
      setAgain('');
      repeatInput.current?.focus();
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
        next = await w.api.unlock(code);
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
    locked: '',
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
    <main
      className="entry"
      data-theme={look.palette}
      data-feed={look.feed}
      data-dense={look.dense}
      data-avatars={look.avatars}
      data-motion={look.motion}
      data-compact={look.compact}
      data-chat={step === 'connected'}
      style={
        {
          '--message-size': look.size + 'px',
          '--bubble-radius': look.radius + 'px',
        } as CSSProperties
      }
    >
      {step !== 'connected' && (
        <header>
          <span className="wordmark">
            <Icon name="coffee" /> CoffeeChat
          </span>
          <button
            type="button"
            className="language"
            onClick={() => setLang(lang === 'ru' ? 'en' : 'ru')}
          >
            {lang === 'ru' ? 'EN' : 'RU'}
          </button>
        </header>
      )}
      {/* До входа нет ни черновика, ни отправки, которые обновление могло бы прервать. */}
      {update && !busy && (step === 'locked' || (step === 'invite' && !invite)) && (
        <p className="update" role="status">
          {t.updateReady}
          <button type="button" className="textButton" onClick={() => applyUpdate(update)}>
            {t.update}
          </button>
        </p>
      )}
      {languageUnsaved && (
        <p role="status">
          {lang === 'ru'
            ? 'Не удалось сохранить выбор языка.'
            : 'Could not save your language preference.'}
        </p>
      )}
      {step !== 'connected' && (
        <AppearancePanel lang={lang} value={look} set={changeLook} failed={lookUnsaved} />
      )}
      <section className="panel">
        <aside>
          <Coffee />
        </aside>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          key={step}
        >
          {step === 'locked' ? (
            <span className="lockIcon">
              <Icon name="lock" />
            </span>
          ) : (
            step !== 'connected' && <Coffee />
          )}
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
          {step !== 'connected' && (
            <>
              <h1 aria-live="polite">{title}</h1>
              <p>{description}</p>
            </>
          )}
          {step === 'invite' && <Install lang={lang} />}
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
            <label className={showPad ? 'pinEntry' : undefined}>
              <span>PIN</span>
              {showPad && (
                <span className="dots" aria-hidden="true">
                  {Array.from({ length: 6 }, (_, i) => (
                    <i key={i} data-filled={i < pin.length} />
                  ))}
                </span>
              )}
              <input
                {...input}
                ref={pinInput}
                aria-invalid={issue === 'pin'}
                aria-describedby={issue === 'pin' ? 'auth-error' : undefined}
                value={pin}
                autoComplete="off"
                inputMode={showPad ? 'none' : 'numeric'}
                onChange={(e) => changePin(e.target.value)}
              />
            </label>
          )}
          {step === 'pin' && (
            <label>
              {t.confirm}
              <input
                {...input}
                ref={repeatInput}
                aria-invalid={issue === 'mismatch'}
                aria-describedby={issue === 'mismatch' ? 'auth-error' : undefined}
                value={again}
                autoComplete="off"
                onChange={(e) => {
                  setAgain(e.target.value.replace(/\D/g, ''));
                  setIssue(null);
                }}
              />
            </label>
          )}
          {showPad && (
            <div
              role="group"
              className="pinPad"
              aria-label={lang === 'ru' ? 'Цифровая клавиатура' : 'Number pad'}
            >
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'erase'].map((key) => {
                const clear = key === 'clear',
                  erase = key === 'erase';
                const label = clear
                  ? lang === 'ru'
                    ? 'Очистить PIN'
                    : 'Clear PIN'
                  : erase
                    ? lang === 'ru'
                      ? 'Стереть цифру'
                      : 'Delete digit'
                    : key;
                return (
                  <button
                    key={key}
                    type="button"
                    aria-label={label}
                    disabled={input.disabled}
                    onClick={() => changePin(clear ? '' : erase ? pin.slice(0, -1) : pin + key)}
                  >
                    {clear ? '×' : erase ? '⌫' : key}
                  </button>
                );
              })}
            </div>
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
              <Chats
                worker={worker}
                lang={lang}
                device={view.device}
                lock={lockAll}
                compact={look.compact}
                toggle={() => changeLook({ ...look, compact: !look.compact })}
                appearance={
                  <AppearancePanel
                    embedded
                    lang={lang}
                    value={look}
                    set={changeLook}
                    failed={lookUnsaved}
                  />
                }
                language={
                  <button
                    type="button"
                    className="language"
                    onClick={() => setLang(lang === 'ru' ? 'en' : 'ru')}
                  >
                    {lang === 'ru' ? 'EN' : 'RU'}
                  </button>
                }
                devicePanel={(visible) => (
                  <details
                    open={visible}
                    className="myDevice"
                    onToggle={(e) => {
                      if (e.currentTarget.open && !fingerprint)
                        void worker.current?.api
                          .deviceFingerprint()
                          .then((value) => {
                            setFingerprint(value);
                            setIssue(null);
                          })
                          .catch(() => setIssue('storage'));
                    }}
                  >
                    <summary>{lang === 'ru' ? 'Моё устройство' : 'My device'}</summary>
                    <strong>{lang === 'ru' ? 'Этот браузер' : 'This browser'}</strong>
                    <p>{description}</p>
                    <strong>{t.device}</strong>
                    <code data-testid="device">{view.device}</code>
                    {issue && <p role="alert">{t.errors[issue]}</p>}
                    {fingerprint && (
                      <>
                        <strong>
                          {lang === 'ru' ? 'Отпечаток устройства' : 'Device fingerprint'}
                        </strong>
                        <code>{fingerprint}</code>
                      </>
                    )}
                    <p>
                      {lang === 'ru'
                        ? 'После блокировки для входа потребуется PIN. Для отзыва устройства обратитесь к администратору.'
                        : 'Unlock with your PIN after locking. Contact your administrator to revoke this device.'}
                    </p>
                    <button type="button" className="primary" onClick={lockAll}>
                      {t.lock} CoffeeChat
                    </button>
                  </details>
                )}
              />
            </>
          )}
          {issue && step !== 'connected' && (
            <p id="auth-error" role="alert">
              {t.errors[issue]}
            </p>
          )}
          {step === 'locked' && (busy || wait > 0) && (
            <p role="status">{busy ? t.working : t.wait + ' ' + wait + ' ' + t.seconds}</p>
          )}
          {button && step !== 'connected' && (
            <button
              className={step === 'pending' ? 'textButton' : 'primary'}
              disabled={
                busy ||
                wait > 0 ||
                (step === 'invite' && !invite.trim()) ||
                (step === 'pin' && (pin.length !== 6 || again.length !== 6))
              }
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
