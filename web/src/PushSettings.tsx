import { useEffect, useState, type RefObject } from 'react';
import type { CryptoWorker } from '@coffeechat/crypto';

type Privacy = Awaited<ReturnType<CryptoWorker['api']['privacy']>>;
const supported = () =>
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const same = (sub: PushSubscription, key: Uint8Array) => {
  const bytes = new Uint8Array(sub.options.applicationServerKey ?? new ArrayBuffer(0));
  return bytes.length === key.length && bytes.every((v, n) => key[n] === v);
};
async function registration() {
  const reg = await navigator.serviceWorker.getRegistration('/');
  if (!reg?.active) throw Error('unavailable');
  return reg;
}
export function PushSettings({
  worker,
  lang,
  settings,
  update,
  offline,
}: {
  worker: RefObject<CryptoWorker | null>;
  lang: 'ru' | 'en';
  settings: Privacy;
  update: (value: Privacy) => void;
  offline: boolean;
}) {
  const t = (ru: string, en: string) => (lang === 'ru' ? ru : en);
  const [busy, wait] = useState(false);
  const [issue, report] = useState('');
  const [present, set] = useState(false);
  const [matches, match] = useState(false);
  const { subscription, publicKey } = settings;
  const available = publicKey.length === 65;
  const enabled = !!subscription && matches;
  const denied = supported() && Notification.permission === 'denied';
  useEffect(() => {
    let stopped = false;
    if (supported())
      void registration()
        .then((reg) => reg.pushManager.getSubscription())
        .then((sub) => {
          if (!stopped) {
            set(!!sub);
            match(!!sub && same(sub, publicKey) && Notification.permission === 'granted');
          }
        })
        .catch(() => undefined);
    return () => {
      stopped = true;
    };
  }, [publicKey, subscription]);
  async function enable() {
    if (busy || !worker.current || offline) return;
    wait(true);
    report('');
    const api = worker.current.api;
    try {
      if (
        Notification.permission !== 'granted' &&
        (await Notification.requestPermission()) !== 'granted'
      ) {
        report(t('Разрешение не получено.', 'Permission not granted.'));
        return;
      }
      const reg = await registration();
      let sub = await reg.pushManager.getSubscription();
      if (sub && !same(sub, publicKey)) {
        if (!(await sub.unsubscribe())) throw Error('unsubscribe');
        sub = null;
      }
      sub ??= await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: new Uint8Array(publicKey),
      });
      set(true);
      const auth = sub.getKey('auth'),
        p256dh = sub.getKey('p256dh');
      if (!auth || !p256dh) throw Error('keys');
      const next = await api.changePush({
        endpoint: sub.endpoint,
        auth: new Uint8Array(auth),
        p256dh: new Uint8Array(p256dh),
      });
      match(true);
      update({ ...settings, subscription: next });
    } catch {
      report(
        t(
          'Не удалось подключить уведомления. Проверьте сеть и поддержку провайдера.',
          'Could not enable notifications. Check your connection and provider support.',
        ),
      );
    } finally {
      wait(false);
    }
  }
  async function disable() {
    if (busy || !worker.current) return;
    const api = worker.current.api;
    wait(true);
    report('');
    const errors: string[] = [];
    if (subscription)
      try {
        await api.changePush({ unbind: subscription });
        update({ ...settings, subscription: '' });
      } catch {
        errors.push(
          t(
            'Сервер ещё не подтвердил отключение. Повторите при подключении.',
            'Server removal is pending. Retry when connected.',
          ),
        );
      }
    if (supported())
      try {
        const reg = await registration();
        const sub = await reg.pushManager.getSubscription();
        if (sub && !(await sub.unsubscribe())) throw Error('unsubscribe');
        set(false);
        match(false);
        for (const notification of await reg.getNotifications({ tag: 'coffeechat-message' }))
          notification.close();
      } catch {
        errors.push(t('Проверьте подписку в браузере.', 'Check your browser subscription.'));
      }
    report(errors.join(' '));
    wait(false);
  }

  return (
    <section className="pushSettings">
      <strong>{t('Уведомления', 'Notifications')}</strong>
      <div className="notificationPreview">
        <b>CoffeeChat</b>
        <span>Новое сообщение</span>
      </div>
      <p>
        {t(
          'На экране блокировки не будет имён и текста чата.',
          'Names and chat text stay off the lock screen.',
        )}
      </p>
      {!available && !present && !subscription && (
        <p>
          {t(
            'На этом сервере уведомления отключены.',
            'Notifications are disabled on this server.',
          )}
        </p>
      )}
      {!available && !subscription && !present ? null : !supported() ? (
        <p>
          {t(
            'Уведомления здесь недоступны. На iPhone запустите приложение с экрана «Домой».',
            'Notifications unavailable. On iPhone, launch from your Home Screen.',
          )}
        </p>
      ) : denied ? (
        <p>
          {t(
            'Разрешите уведомления в настройках браузера или устройства.',
            'Allow notifications in browser or device settings.',
          )}
        </p>
      ) : (
        available &&
        !enabled && (
          <button type="button" disabled={busy || offline} onClick={() => void enable()}>
            {subscription
              ? t('Обновить подписку', 'Renew subscription')
              : t('Включить уведомления', 'Enable notifications')}
          </button>
        )
      )}
      {(subscription || present) && (
        <button type="button" disabled={busy} onClick={() => void disable()}>
          {t('Отключить уведомления', 'Disable notifications')}
        </button>
      )}
      {issue && <p role="alert">{issue}</p>}
    </section>
  );
}
