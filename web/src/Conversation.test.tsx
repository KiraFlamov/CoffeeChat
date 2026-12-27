import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Conversation, useMessages } from './Conversation';
import type { CryptoWorker } from '@coffeechat/crypto';

afterEach(cleanup);

it('limits idle reads but wakes on a live event and a reconnect', async () => {
  vi.useFakeTimers();
  try {
    const status = { revision: 1, connection: 1, online: true };
    const api = { journalStatus: async () => status, messages: vi.fn().mockResolvedValue([]) };
    const worker = { current: { api } as unknown as CryptoWorker };
    const hook = renderHook(() => useMessages(worker));
    const tick = async (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    await tick(599400);
    expect(api.messages).toHaveBeenCalledTimes(1);
    await tick(600);
    expect(api.messages).toHaveBeenCalledTimes(2);
    status.revision++;
    await tick(600);
    expect(api.messages).toHaveBeenCalledTimes(3);
    await tick(45000);
    expect(api.messages).toHaveBeenCalledTimes(3);
    status.connection++;
    status.revision++;
    await tick(600);
    expect(hook.result.current.connection).toBe(2);
    expect(api.messages).toHaveBeenCalledTimes(4);
    hook.unmount();
  } finally {
    vi.useRealTimers();
  }
});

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
it('restores a legacy draft after returning and keeps it when local saving fails', async () => {
  const drafts = new Map();
  const props = {
    thread: { group: 'g', peer: 'p', lines: [] },
    lang: 'en' as const,
    back: vi.fn(),
    send: vi.fn().mockRejectedValue(new Error('storage')),
    notice: '',
    retry: vi.fn(),
    drafts,
  };
  const first = render(<Conversation {...props} />);
  fireEvent.change(first.getByRole('textbox'), { target: { value: 'Local draft' } });
  first.unmount();
  const second = render(<Conversation {...props} />);
  expect(second.getByDisplayValue('Local draft')).toBeDefined();
  fireEvent.click(second.getByText('Send'));
  await second.findByRole('alert');
  expect(second.getByDisplayValue('Local draft')).toBeDefined();
  expect(drafts.get('g').text).toBe('Local draft');
});
