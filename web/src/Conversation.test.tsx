import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Conversation } from './Conversation';

afterEach(cleanup);

it('sends on Enter, preserves Shift+Enter and IME, and returns focus to the draft', async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  render(
    <Conversation
      thread={{ group: 'g', peer: 'p', lines: [] }}
      lang="ru"
      back={vi.fn()}
      send={send}
      notice=""
      retry={vi.fn()}
    />,
  );
  const input = screen.getByRole('textbox', { name: 'Сообщение' });
  fireEvent.change(input, { target: { value: 'Кофе?' } });
  expect(fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })).toBe(true);
  expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true);
  expect(send).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(send).toHaveBeenCalledExactlyOnceWith('g', 'Кофе?');
  expect((input as HTMLTextAreaElement).value).toBe('');
});
