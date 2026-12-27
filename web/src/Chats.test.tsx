import { cleanup, fireEvent, render, within, waitFor } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import type { CryptoWorker } from '@coffeechat/crypto';
import { Chats } from './Chats';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function setup(
  visible = vi.fn().mockResolvedValue(undefined),
  createGroup = vi.fn(),
  event = vi.fn(),
  member = 'peer',
  title = 'Friends',
  typing?: () => Promise<void>,
) {
  const api = {
    ...(typing && {
      typing,
      selectRoom: async () => undefined,
      privacy: async () => ({ typing: true, typingAvailable: true, publicKey: new Uint8Array() }),
    }),
    visible,
    createGroup,
    event,
    journalStatus: async () => ({ revision: 1, connection: 1, online: true }),
    syncChats: async () => ({ chats: [], available: true }),
    messages: async () => [
      { peer: 'abcdef0123', group: 'direct', lines: [], names: { abcdef0123: { name: 'Alice' } } },
    ],
    rooms: async () => ({
      enabled: true,
      failures: [],
      rooms: [
        {
          group: 'coffee',
          title,
          owner: 'peer',
          members: [member, 'my-device'],
          people: 'snapshot',
          blocked: [],
          drafts: [],
          names: {},
          posts: [
            {
              key: 'incoming',
              author: 'peer',
              reactions: {},
              text: 'Coffee?',
              composedAt: 123,
              unread: true,
            },
          ],
        },
      ],
    }),
  };
  const worker = { current: { api } as unknown as CryptoWorker };
  const ui = render(
    <Chats
      worker={worker}
      lang="en"
      device="my-device"
      compact
      toggle={vi.fn()}
      appearance={<span>Palette</span>}
      language={null}
      devicePanel={(visible) => (visible ? <span>Device details</span> : null)}
      lock={vi.fn()}
    />,
  );
  const dialog = ui.container.querySelector('dialog');
  if (!dialog) throw Error('Missing settings dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  return ui;
}

it('sends only one typing hint per draft even after reopening a group', async () => {
  const typing = vi.fn().mockResolvedValue(undefined);
  const ui = setup(undefined, undefined, undefined, undefined, undefined, typing);
  const write = (value: string) => {
    const input = ui.getByLabelText('Message');
    input.focus();
    fireEvent.change(input, { target: { value } });
  };
  fireEvent.click(await ui.findByTestId('open-group'));
  write('one');
  await waitFor(() => expect(typing).toHaveBeenCalledTimes(1));
  fireEvent.click(ui.getByLabelText('All chats'));
  fireEvent.click(await ui.findByTestId('open-group'));
  write('one more');
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(typing).toHaveBeenCalledTimes(1);
  write('');
  write('two');
  await waitFor(() => expect(typing).toHaveBeenCalledTimes(2));
});

it('filters groups and direct chats together, keeping an open draft across settings and navigation', async () => {
  const ui = setup();
  const friends = await ui.findByTestId('open-group');
  expect(within(friends).getByLabelText('Unread messages 1')).toBeDefined();
  const search = ui.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'ABCD' } });
  expect(ui.queryByTestId('open-group')).toBeNull();
  fireEvent.click(await ui.findByTestId('open-chat'));
  fireEvent.change(ui.getByLabelText('Message'), { target: { value: 'later' } });
  const chat = ui.container.querySelector('.conversation');
  if (!(chat instanceof HTMLElement)) throw Error('Missing conversation');
  fireEvent.click(within(chat).getByLabelText('Settings'));
  const drawer = within(ui.getByRole('dialog'));
  expect(drawer.getByText('Palette')).toBeDefined();
  fireEvent.click(drawer.getByText('Device'));
  expect(drawer.getByText('Device details')).toBeDefined();
  fireEvent.click(drawer.getByLabelText('Close'));
  expect(ui.getByDisplayValue('later')).toBeDefined();
  fireEvent.click(within(chat).getByLabelText('← All chats'));
  expect(within(ui.getByTestId('open-chat')).getByText('later')).toBeDefined();
  fireEvent.change(search, { target: { value: 'none' } });
  expect(ui.getByText('No matches')).toBeDefined();
});

it('reopens creation with a collapsed group form and preserves the selected IDs', async () => {
  const ui = setup();
  await ui.findByTestId('open-group');
  const open = () => fireEvent.click(ui.getByLabelText('New chat'));
  open();
  const section = ui.container.querySelector('.groupBuilder') as HTMLDetailsElement;
  section.open = true;
  fireEvent.change(within(section).getByLabelText(/device IDs/), {
    target: { value: 'a'.repeat(32) },
  });
  fireEvent.click(ui.getByLabelText('Close'));
  open();
  expect(ui.container.querySelector('.groupBuilder[open]')).toBeNull();
  expect(ui.getByDisplayValue('a'.repeat(32))).toBeDefined();
});

it('suspends read tracking behind the settings dialog and rechecks on close', async () => {
  const visible = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const disconnect = vi.fn();
  const callbacks: (() => void)[] = [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      report: (entries: { target: Element; intersectionRatio: number }[]) => void;
      constructor(report: (entries: { target: Element; intersectionRatio: number }[]) => void) {
        this.report = report;
      }
      observe(target: Element) {
        callbacks.push(() => this.report([{ target, intersectionRatio: 1 }]));
      }
      disconnect = disconnect;
    },
  );
  const ui = setup(visible);
  fireEvent.click(await ui.findByTestId('open-group'));
  expect(callbacks).toHaveLength(1);
  fireEvent.click(within(ui.getByRole('navigation')).getByLabelText('Settings'));
  expect(disconnect).toHaveBeenCalledOnce();
  callbacks[0]?.();
  expect(visible).not.toHaveBeenCalled();
  fireEvent.click(ui.getByLabelText('Close'));
  callbacks[1]?.();
  expect(visible).toHaveBeenCalledExactlyOnceWith('coffee', ['incoming']);
});

const peer = 'b'.repeat(32);
async function reviewGroup(ui: ReturnType<typeof setup>, title = 'Coffee') {
  await ui.findByTestId('open-group');
  fireEvent.click(ui.getByLabelText('New chat'));
  const form = within(ui.getByRole('dialog'));
  fireEvent.click(form.getByText('Create group'));
  fireEvent.change(form.getByLabelText(/Group name/), { target: { value: title } });
  fireEvent.change(form.getByLabelText(/device IDs/), { target: { value: peer } });
  fireEvent.click(form.getByText('Review members'));
  return form;
}

it.each(['match', 'changed', 'rejected'])(
  'checks the reviewed members before queuing a group name (%s)',
  async (scenario) => {
    const event = vi.fn();
    if (scenario === 'rejected') event.mockRejectedValueOnce(Error('storage'));
    const create = vi.fn().mockResolvedValue('coffee');
    const ui = setup(undefined, create, event, scenario === 'changed' ? 'other' : peer, '');
    const form = await reviewGroup(ui);
    expect(create).not.toHaveBeenCalled();
    fireEvent.click(form.getByRole('button', { name: 'Create group' }));
    await waitFor(() => expect(ui.queryByRole('dialog')).toBeNull());
    expect(create).toHaveBeenCalledExactlyOnceWith([peer]);
    if (scenario !== 'changed')
      expect(event).toHaveBeenCalledExactlyOnceWith(
        'coffee',
        { kind: 'title', title: 'Coffee' },
        'snapshot',
      );
    else expect(event).not.toHaveBeenCalled();
    if (scenario !== 'match') expect(await ui.findByText(/Group created/)).toBeDefined();
    else expect(ui.queryByRole('alert')).toBeNull();
  },
);

it('keeps the review on creation failure and retries without a title', async () => {
  const create = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce('coffee');
  const event = vi.fn();
  const ui = setup(undefined, create, event, peer, '');
  const form = await reviewGroup(ui, '  ');
  const submit = form.getByRole('button', { name: 'Create group' });
  fireEvent.click(submit);
  const alert = await form.findByRole('alert');
  await waitFor(() => expect(document.activeElement).toBe(alert));
  expect(form.getByText(peer)).toBeDefined();
  fireEvent.click(submit);
  await waitFor(() => expect(ui.queryByRole('dialog')).toBeNull());
  expect(create.mock.calls).toEqual([[[peer]], [[peer]]]);
  expect(event).not.toHaveBeenCalled();
});

it('shows a message before saving, keeps it queued and restores a failed draft', async () => {
  const event = vi
    .fn()
    .mockRejectedValueOnce(Error('storage'))
    .mockResolvedValueOnce({ key: 'new', revision: 2 });
  const ui = setup(undefined, undefined, event);
  fireEvent.click(await ui.findByTestId('open-group'));
  const input = ui.getByLabelText('Message') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: 'On my way' } });
  fireEvent.click(ui.getByTestId('send'));
  expect(ui.getByTestId('sending').textContent).toContain('Sending');
  expect(input.value).toBe('');
  expect(within(ui.getByRole('log')).getByText('On my way')).toBeDefined();
  await waitFor(() => expect(input.value).toBe('On my way'));
  expect(ui.queryByTestId('sending')).toBeNull();
  expect(ui.queryByTestId('queued')).toBeNull();
  fireEvent.click(ui.getByTestId('send'));
  await ui.findByTestId('queued');
  expect(ui.getAllByText('On my way')).toHaveLength(1);
  expect(input.value).toBe('');
});

it('shows pending reactions on their original message and rolls back on failure', async () => {
  const ui = setup(undefined, undefined, vi.fn().mockRejectedValueOnce(Error('storage')));
  fireEvent.click(await ui.findByTestId('open-group'));
  const bubble = within(ui.getByTestId('bubble'));
  fireEvent.click(bubble.getByLabelText('Actions'));
  fireEvent.click(bubble.getByRole('button', { name: '👍' }));
  expect(bubble.getByTestId('sending').textContent).toContain('👍');
  await waitFor(() => expect(bubble.queryByTestId('sending')).toBeNull());
  expect(bubble.queryByTestId('queued')).toBeNull();
});
