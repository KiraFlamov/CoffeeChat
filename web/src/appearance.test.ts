import { afterEach, expect, it } from 'vitest';
import { appearanceKey, profile, readAppearance } from './appearance';

afterEach(() => localStorage.removeItem(appearanceKey));
it('читает только известные параметры оформления', () => {
  const look = { ...profile('filter'), size: 22, palette: 'latte' };
  localStorage.setItem(appearanceKey, JSON.stringify({ ...look, token: 'dummy' }));
  expect(readAppearance()).toEqual(look);
});
it.each([{ version: 2 }, { size: 11 }, { radius: 27 }, { palette: 'custom' }, { compact: 1 }])(
  'возвращает стандартный профиль при ошибке %o',
  (patch) => {
    localStorage.setItem(appearanceKey, JSON.stringify({ ...profile('latte'), ...patch }));
    expect(readAppearance()).toEqual(profile('espresso'));
  },
);
