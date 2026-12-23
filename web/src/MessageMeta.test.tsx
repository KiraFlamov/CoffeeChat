import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ChatSummary, Receipts } from './MessageMeta';

afterEach(cleanup);

it('показывает статус набора, затем черновик, затем последнее сообщение', () => {
  const props = {
    title: 'Кофе',
    lang: 'ru' as const,
    posts: [{ text: 'Привет', unread: true, composedAt: 1700000000000 }],
  };
  const ui = render(<ChatSummary {...props} typing draft="Ответ" />);
  expect(ui.getByText('Печатает…')).toBeDefined();
  expect(ui.queryByText('Ответ')).toBeNull();
  ui.rerender(<ChatSummary {...props} draft="Ответ" />);
  expect(ui.getByText('Ответ')).toBeDefined();
  ui.rerender(<ChatSummary {...props} />);
  expect(ui.getByText('Привет')).toBeDefined();
  expect(ui.getByLabelText('Непрочитанных сообщений 1')).toBeDefined();
  expect(ui.container.querySelector('time')?.dateTime).toBe(new Date(1700000000000).toISOString());
});

it('не раскрывает удалённый текст через старое превью и не считает его непрочитанным', () => {
  const ui = render(
    <ChatSummary
      title="Coffee"
      lang="en"
      posts={[{ text: 'hidden', deleted: true, unread: true }]}
      fallback="hidden"
    />,
  );
  expect(ui.getByText('Deleted')).toBeDefined();
  expect(ui.queryByText('hidden')).toBeNull();
  expect(ui.container.querySelector('.unread, time')).toBeNull();
});

it('показывает раздельные счётчики доставки и чтения группы', () => {
  const ui = render(<Receipts lang="ru" total={3} delivered={['one', 'two']} read={['one']} />);
  expect(ui.getByLabelText('Отправлено · Доставлено 2/3 · Прочитано 1/3').textContent).toBe(
    'Прочитано 1/3',
  );
  expect(ui.getByText('Доставлено 2/3 · one, two')).toBeDefined();
  expect(ui.getByText('Прочитано 1/3 · one')).toBeDefined();
});
it('различает отправку и доставку без подтверждения чтения', () => {
  const ui = render(<Receipts lang="en" total={1} delivered={[]} read={[]} />);
  expect(ui.getByLabelText('Sent · Delivered 0/1 · Read 0/1').textContent).toBe('✓');
  ui.rerender(<Receipts lang="en" total={1} delivered={['one']} read={[]} />);
  expect(ui.getByLabelText('Sent · Delivered 1/1 · Read 0/1').textContent).toBe('✓✓');
});
