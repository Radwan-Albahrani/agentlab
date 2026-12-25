import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { NO_CHAT_CLEANUP, type ChatCleanup } from '@agentlab/core/chat-cleanup';
import { useChatCleanup, useSaveChatCleanup } from '@/features/cleanup/api/chatCleanup';
import { chatCleanupLine } from '@/features/cleanup/utils/chatCleanup';
import { ApiProvider } from '@/shared/api/provider';
import { FeedbackContext, type Feedback } from '@/shared/hooks/feedback';

const json = (body: unknown, status = 200) => Response.json(body, { status });

// A hub holding the switches, whose saves answer only when the test lets them.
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
  const tap = (which: keyof ChatCleanup, on = true) => {
    act(() => {
      view.result.current.save(which, on);
    });
  };
  return { view, tap, toast, shown: () => view.result.current.read.data };
}

const answer = async (h: ReturnType<typeof hub>, n: number, refusal?: string) => {
  await waitFor(() => {
    expect(h.sends.length).toBeGreaterThan(n);
  });
  act(() => {
    h.sends[n]?.answer(refusal);
  });
};

describe('the chat cleanup switches', () => {
  it('keeps both of two quick taps, on screen and saved', async () => {
    const h = hub();
    const s = await screen();
    s.tap('helpers');
    s.tap('own');
    const both = { ...NO_CHAT_CLEANUP, helpers: true, own: true };
    await waitFor(() => {
      expect(s.shown()).toEqual(both);
    });
    await answer(h, 0);
    expect(s.shown()).toEqual(both); // the first answer doesn't undo the second tap
    await answer(h, 1);
    await waitFor(() => {
      expect(h.saved()).toEqual(both);
    });
    expect(s.shown()).toEqual(both);
    expect(s.toast).not.toHaveBeenCalled();
  });

  it('puts a refused switch back and says why, keeping the one tapped after it', async () => {
    const h = hub();
    const s = await screen();
    s.tap('files');
    await waitFor(() => {
      expect(h.sends).toHaveLength(1);
    });
    s.tap('copies');
    await answer(h, 0, 'The agent did not answer.');
    await answer(h, 1);
    const copies = { ...NO_CHAT_CLEANUP, copies: true };
    await waitFor(() => {
      expect(s.shown()).toEqual(copies);
    });
    expect(h.sends[1]?.body).toEqual(copies);
    expect(s.toast).toHaveBeenCalledWith('The agent did not answer.', true);
  });

  it('sends a tap made while the switches are read again, not the old ones over it', async () => {
    const h = hub();
    const s = await screen();
    s.tap('helpers');
    s.tap('own');
    await act(() => s.view.result.current.read.refetch()); // the hub doesn't have either yet
    await answer(h, 0);
    await answer(h, 1);
    await waitFor(() => {
      expect(h.saved()).toEqual({ ...NO_CHAT_CLEANUP, helpers: true, own: true });
    });
    await waitFor(() => {
      expect(s.shown()).toEqual(h.saved());
    });
  });

  it('says how many are on', () => {
    expect(chatCleanupLine(NO_CHAT_CLEANUP)).toBe('Off');
    expect(chatCleanupLine({ ...NO_CHAT_CLEANUP, own: true, files: true })).toBe('2 on');
  });
});
