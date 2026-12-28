import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { NO_CHAT_CLEANUP, type ChatCleanup } from '@agentlab/core/chat-cleanup';
import { useChatCleanup, useSaveChatCleanup } from '@/features/cleanup/api/chatCleanup';
import { chatCleanupLine, ruleValue, type CleanupChange } from '@/features/cleanup/utils/chatCleanup';
import { ApiProvider } from '@/shared/api/provider';
import { FeedbackContext, type Feedback } from '@/shared/hooks/feedback';

const json = (body: unknown, status = 200) => Response.json(body, { status });

// A hub holding the setting, whose saves answer only when the test lets them.
function hub() {
  let saved: ChatCleanup = NO_CHAT_CLEANUP;
  const sends: { body: ChatCleanup; answer: (refusal?: string) => void }[] = [];
  vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Promise.resolve(json(saved));
    const body = JSON.parse(init.body as string) as ChatCleanup;
    return new Promise<Response>((resolve) => {
      sends.push({
        body,
        answer: (refusal) => {
          if (!refusal) saved = body;
          resolve(refusal ? json({ error: refusal }, 400) : json({ message: body }));
        },
      });
    });
  });
  return { sends, saved: () => saved };
}

async function screen() {
  const toast = vi.fn<Feedback['toast']>();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiProvider>
      <FeedbackContext value={{ toast } as unknown as Feedback}>{children}</FeedbackContext>
    </ApiProvider>
  );
  const view = renderHook(() => ({ read: useChatCleanup('admin'), save: useSaveChatCleanup('admin') }), { wrapper });
  await waitFor(() => {
    expect(view.result.current.read.data).toBeDefined();
  });
  const save = (change: CleanupChange) => {
    act(() => {
      view.result.current.save(change);
    });
  };
  return { view, save, toast, shown: () => view.result.current.read.data };
}

const answer = async (h: ReturnType<typeof hub>, n: number, refusal?: string) => {
  await waitFor(() => {
    expect(h.sends.length).toBeGreaterThan(n);
  });
  act(() => {
    h.sends[n]?.answer(refusal);
  });
};

const helpers: CleanupChange = { chats: { helpers: { action: 'delete', days: 10 } } };
const own: CleanupChange = { chats: { own: { action: 'archive', days: 45 } } };
const both: ChatCleanup = { ...NO_CHAT_CLEANUP, chats: { ...NO_CHAT_CLEANUP.chats, ...helpers.chats, ...own.chats } };

describe('saving the chat cleanup', () => {
  it('keeps both of two quick saves, on screen and saved', async () => {
    const h = hub();
    const s = await screen();
    s.save(helpers);
    s.save(own);
    await waitFor(() => {
      expect(s.shown()).toEqual(both);
    });
    await answer(h, 0);
    expect(s.shown()).toEqual(both); // the first answer doesn't undo the second save
    await answer(h, 1);
    await waitFor(() => {
      expect(h.saved()).toEqual(both);
    });
    expect(s.shown()).toEqual(both);
    expect(s.toast).not.toHaveBeenCalled();
  });

  it('puts a refused change back and says why, keeping the one made after it', async () => {
    const h = hub();
    const s = await screen();
    s.save({ files: { ...NO_CHAT_CLEANUP.files, on: true } });
    await waitFor(() => {
      expect(h.sends).toHaveLength(1);
    });
    s.save({ copies: true });
    await answer(h, 0, 'The agent did not answer.');
    await answer(h, 1);
    const copies = { ...NO_CHAT_CLEANUP, copies: true };
    await waitFor(() => {
      expect(s.shown()).toEqual(copies);
    });
    expect(h.sends[1]?.body).toEqual(copies);
    expect(s.toast).toHaveBeenCalledWith('The agent did not answer.', true);
  });

  it('sends a change made while the setting is read again, not the old one over it', async () => {
    const h = hub();
    const s = await screen();
    s.save(helpers);
    s.save(own);
    await act(() => s.view.result.current.read.refetch()); // the hub doesn't have either yet
    await answer(h, 0);
    await answer(h, 1);
    await waitFor(() => {
      expect(h.saved()).toEqual(both);
    });
    await waitFor(() => {
      expect(s.shown()).toEqual(h.saved());
    });
  });

  it('says what a kind does and how many kinds are cleaned', () => {
    expect(ruleValue({ action: 'keep', days: 7 })).toBe('Keep');
    expect(ruleValue({ action: 'archive', days: 30 })).toBe('Archive, 30 days');
    expect(ruleValue({ action: 'delete', days: 1 })).toBe('Delete, 1 day');
    expect(chatCleanupLine(NO_CHAT_CLEANUP)).toBe('Off');
    expect(chatCleanupLine({ ...NO_CHAT_CLEANUP, copies: true })).toBe('Files only');
    expect(chatCleanupLine(both)).toBe('2 kinds of chat');
    expect(chatCleanupLine({ ...NO_CHAT_CLEANUP, chats: { ...NO_CHAT_CLEANUP.chats, ...own.chats } })).toBe(
      '1 kind of chat',
    );
  });
});
