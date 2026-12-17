import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { createBrowserDeps } from './checks/browserDeps';
import { loadConfig } from './config';
import './index.css';
import { SignIn } from './SignIn';

const root = document.getElementById('root');
if (!root) {
  throw new Error('В index.html нет элемента #root');
}

// На статическом хостинге без frame-ancestors не открываем хранилище во фрейме.
if (window.top !== window.self) {
  root.textContent = 'Откройте CoffeeChat в отдельной вкладке.';
} else {
  const config = { ...loadConfig(), adminKey: import.meta.env.VITE_ADMIN_PUBLIC_KEY ?? '' };
  if (import.meta.env.MODE === 'prod' && location.origin !== config.apiUrl) {
    location.replace(config.apiUrl);
  } else {
    createRoot(root).render(
      <StrictMode>
        {new URLSearchParams(location.search).has('status') ? (
          <App deps={createBrowserDeps(config)} />
        ) : (
          <SignIn config={config} />
        )}
      </StrictMode>,
    );
  }
}
