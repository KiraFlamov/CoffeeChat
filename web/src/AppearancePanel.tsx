import { palettes, profile, type Appearance } from './appearance';

export function AppearancePanel({
  lang,
  embedded,
  failed,
  value,
  set,
}: {
  embedded?: boolean;
  failed: boolean;
  lang: 'ru' | 'en';
  value: Appearance;
  set: (a: Appearance) => void;
}) {
  const t = (ru: string, en: string) => (lang === 'ru' ? ru : en);
  const names = {
    espresso: t('Эспрессо', 'Espresso'),
    latte: t('Латте', 'Latte'),
    filter: t('Фильтр', 'Filter'),
  };
  function change(patch: Partial<Appearance>) {
    const next = { ...value, ...patch };
    set(next);
  }
  const options = {
    dense: t('Плотная компоновка', 'Dense layout'),
    motion: t('Анимации', 'Animations'),
    avatars: t('Аватары', 'Avatars'),
  };
  return (
    <details className="appearance" open={!!embedded}>
      <summary>{t('Оформление', 'Appearance')}</summary>
      <div className="messages preview" aria-hidden="true">
        <div className="theirs">{t('По чашке кофе?', 'Coffee?')}</div>
        <div className="mine">{t('Давай!', 'Sure!')}</div>
      </div>
      <small>{t('Готовый профиль', 'Preset')}</small>
      <div className="profiles">
        {palettes.map((key) => (
          <button type="button" key={key} data-swatch={key} onClick={() => change(profile(key))}>
            {names[key]}
          </button>
        ))}
      </div>
      <label>
        {t('Цветовая тема', 'Color theme')}
        <select
          value={value.palette}
          onChange={(e) => change({ palette: e.target.value as Appearance['palette'] })}
        >
          {palettes.map((key) => (
            <option key={key} value={key}>
              {names[key]}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('Сообщения', 'Messages')}
        <select
          value={String(value.feed)}
          onChange={(e) => change({ feed: e.target.value === 'true' })}
        >
          <option value="false">{t('Пузырьки', 'Bubbles')}</option>
          <option value="true">{t('Лента', 'Feed')}</option>
        </select>
      </label>
      <label>
        {t('Панель на ПК', 'Desktop panel')}
        <select
          value={String(value.compact)}
          disabled={!value.avatars}
          onChange={(e) => change({ compact: e.target.value === 'true' })}
        >
          <option value="true">{t('Компактная', 'Compact')}</option>
          <option value="false">{t('Стандартная', 'Standard')}</option>
        </select>
      </label>
      <label>
        {t('Размер текста', 'Text size')} · {value.size} px
        <input
          type="range"
          min="12"
          max="22"
          value={value.size}
          onChange={(e) => change({ size: e.target.valueAsNumber })}
        />
      </label>
      {!value.feed && (
        <label>
          {t('Скругление', 'Corner radius')} · {value.radius} px
          <input
            type="range"
            min="0"
            max="26"
            value={value.radius}
            onChange={(e) => change({ radius: e.target.valueAsNumber })}
          />
        </label>
      )}
      {(Object.keys(options) as (keyof typeof options)[]).map((key) => (
        <label key={key}>
          <input
            type="checkbox"
            checked={value[key]}
            onChange={(e) => change({ [key]: e.target.checked })}
          />
          {options[key]}
        </label>
      ))}
      <button className="textButton" type="button" onClick={() => change(profile('espresso'))}>
        {t('Сбросить оформление', 'Reset appearance')}
      </button>
      {failed && (
        <p role="alert">
          {t(
            'Не удалось сохранить оформление на устройстве.',
            'Could not save appearance on this device.',
          )}
        </p>
      )}
    </details>
  );
}
