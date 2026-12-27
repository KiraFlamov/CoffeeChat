import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GroupBuilder } from './GroupBuilder';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const device = 'a'.repeat(32);
const peer = 'b'.repeat(32);
const props = {
  device,
  lang: 'ru' as const,
  busy: false,
  offline: false,
  pending: undefined,
  contacts: [{ peer, name: 'Лис' }],
  edit: vi.fn(),
  title: '',
  rename: vi.fn(),
  create: vi.fn(),
};
it.each([
  [device, 'Уберите свой ID'],
  [peer + ', ' + peer.toUpperCase(), 'Уберите повторы'],
  ['123', '32 символа'],
  [Array.from({ length: 10 }, (_, i) => String(i).repeat(32)).join(','), 'до 9 человек'],
  ['', 'хотя бы одного'],
])('объясняет недоступность создания группы (%s)', (ids, hint) => {
  const ui = render(<GroupBuilder {...props} ids={ids} />);
  expect(ui.container.querySelector('button')?.disabled).toBe(true);
  expect(ui.container.querySelector('[role=status]')?.textContent).toContain(hint);
});
it('сверяет нормализованный состав и уважает отмену', () => {
  const create = vi.fn();
  const ui = render(
    <GroupBuilder {...props} create={create} title=" Кофейня " ids={peer.toUpperCase()} />,
  );
  fireEvent.click(ui.getByText('Создать группу'));
  fireEvent.click(ui.getByText('Проверить состав'));
  expect(ui.getByText('Кофейня')).toBeDefined();
  expect(ui.getByText(peer)).toBeDefined();
  expect(ui.getByText(device)).toBeDefined();
  expect(ui.getByText('Лис')).toBeDefined();
  fireEvent.click(ui.getByText('Изменить состав'));
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(ui.getByText('Проверить состав'));
  fireEvent.click(ui.getByRole('button', { name: 'Создать группу' }));
  expect(create).toHaveBeenCalledExactlyOnceWith([peer], 'Кофейня');
});
it('разрешает выбрать участника без сети, создание недоступно', () => {
  const edit = vi.fn();
  const ui = render(<GroupBuilder {...props} lang="en" edit={edit} offline ids="" />);
  fireEvent.click(ui.getByLabelText(/Лис/));
  expect(edit).toHaveBeenCalledWith(peer);
  expect(ui.container.querySelector('button')?.disabled).toBe(true);
  expect(ui.getByText('Reconnect to create a group.')).toBeDefined();
});

it('проверяет длину названия в байтах', () => {
  const ui = render(<GroupBuilder {...props} ids={peer} title={'я'.repeat(65)} />);
  expect(ui.getByText('Проверить состав').hasAttribute('disabled')).toBe(true);
  expect(ui.getByText(/128 байт/)).toBeDefined();
});
