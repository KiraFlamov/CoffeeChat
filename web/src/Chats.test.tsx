import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import type { CryptoWorker } from '@coffeechat/crypto';
import { Chats } from './Chats';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function setup(visible = vi.fn().mockResolvedValue(undefined)) {
  const api = {
    visible,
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
          title: 'Friends',
          owner: 'peer',
          members: ['peer', 'my-device'],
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
      devicePanel={null}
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
  fireEvent.change(within(section).getByRole('textbox'), { target: { value: 'a'.repeat(32) } });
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
