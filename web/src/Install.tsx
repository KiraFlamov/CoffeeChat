import { useEffect, useState } from 'react';

type InstallEvent = Event & { prompt: () => Promise<unknown> };

export function Install({ lang, registered = false }: { lang: 'ru' | 'en'; registered?: boolean }) {
  const [prompt, setPrompt] = useState<InstallEvent>();
  const [installed, setInstalled] = useState(() =>
    Boolean(
      window.matchMedia?.('(display-mode: standalone)').matches ||
      ('standalone' in navigator && navigator.standalone),
    ),
  );
  useEffect(() => {
    const offer = (event: Event) => {
      event.preventDefault();
      setPrompt(event as InstallEvent);
    };
    const done = () => setInstalled(true);
    window.addEventListener('beforeinstallprompt', offer);
    window.addEventListener('appinstalled', done);
    return () => {
      window.removeEventListener('beforeinstallprompt', offer);
      window.removeEventListener('appinstalled', done);
    };
  }, []);
  const apple =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const ru = lang === 'ru';
  if (installed || (!apple && !prompt && !/Android/.test(navigator.userAgent))) return null;
  const title = ru ? 'Установить CoffeeChat' : 'Install CoffeeChat';
  if (prompt)
    return (
      <button
        type="button"
        className="textButton"
        onClick={() => {
          void prompt.prompt().catch(() => undefined);
          setPrompt(undefined);
        }}
      >
        {title}
      </button>
    );
  return (
    <details className="install">
      <summary>{title}</summary>
      <ol>
        {(apple
          ? ru
            ? [
                'Откройте CoffeeChat в Safari.',
                'Нажмите «Поделиться» и выберите «На экран Домой».',
                'Нажмите «Добавить».',
              ]
            : ['Open CoffeeChat in Safari.', 'Tap Share, then Add to Home Screen.', 'Tap Add.']
          : ru
            ? [
                'Откройте CoffeeChat в Chrome.',
                'В меню выберите «Добавить на главный экран».',
                'Нажмите «Установить».',
              ]
            : [
                'Open CoffeeChat in Chrome.',
                'Choose Add to Home screen from the menu.',
                'Tap Install.',
              ]
        ).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ol>
      <p>
        {registered
          ? ru
            ? 'Откройте CoffeeChat с главного экрана. Если приложение запросит приглашение, не удаляйте данные браузера и обратитесь к администратору.'
            : 'Open CoffeeChat from your home screen. If asked for an invite, keep your browser data and contact your administrator.'
          : ru
            ? 'Перед регистрацией откройте CoffeeChat с главного экрана.'
            : 'Open CoffeeChat from your home screen before registering.'}
      </p>
    </details>
  );
}
