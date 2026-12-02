import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { vi } from 'vitest';
import type { CaseItem, ConversationLine, Faces, Task } from '../../api/types';
import { ledgerLines } from '../../lib/companion';
import { Conversation, privateTalk, theirs } from './Conversation';

// pictures as plain elements: jsdom never loads an image, so the kit's Avatar would only ever show initials
vi.mock('../../ui/status', async (real) => ({
  ...(await real<object>()),
  Avatar: ({ name, src }: { name: string; src?: string }) => <i data-face={name} data-src={src ?? ''} />,
  CompanionAvatar: ({ profile }: { profile: string }) => <i data-face="companion" data-profile={profile} />,
}));

const now = 1_800_000_000;
const item = (seq: number, over: Partial<CaseItem>): CaseItem => ({
  seq,
  kind: 'in',
  state: 'received',
  at: now + seq * 60,
  history: [],
  ...over,
});

// the errand the owner reported: Reem's ask, your exchange in the errand's thread (your DM), T3, the reply to her
const errand = {
  id: 'e1',
  party: 'errand',
  requester: 'Reem',
  copied: '',
  clearing: '',
  conversation: [],
  items: [
    item(1, { label: 'Reem', text: 'Hala team, could you kindly grant me access to Treeflow?' }),
    item(2, { kind: 'final', to: 'thread', state: 'sent', text: 'Reem asks for Treeflow access. Add her?' }),
    item(3, { label: 'Radwan', text: 'Yes, add her to the Hala team' }),
    item(4, { kind: 'final', to: 't3', state: 'sent', text: 'Added Reem to the Hala team in Treeflow.' }),
    item(5, { kind: 'message', to: 'requester', label: 'Reem', state: 'sent', text: 'Done: you have access now.' }),
  ],
} as unknown as Task;

function show(faces: Faces = { people: { Reem: 'https://x/reem.png' }, companion: '', owner: 'https://x/me.png' }) {
  const l = ledgerLines(errand, 'Reem', 'Leafy', 'slack');
  return render(
    <MemoryRouter>
      <Conversation
        t={errand}
        lines={l.thread}
        talk={l.you}
        agent={l.t3}
        events={[]}
        me="Leafy"
        who="Reem"
        link=""
        faces={faces}
        profile="scout"
      />
    </MemoryRouter>,
  );
}

const row = (name: string | RegExp) => screen.getByRole('article', { name });

describe('a case timeline', () => {
  it('says who saw each entry, and counts what Reem saw', () => {
    show();
    expect(screen.getByText(/Reem saw 2 of 5 messages/)).toBeTruthy();
    // what she saw: her ask and the reply to her, in the thread with her
    expect(within(row(/^Reem at/)).getByText('In the thread with Reem')).toBeTruthy();
    expect(within(row(/^Leafy at/)).getByText('Done: you have access now.')).toBeTruthy();
    expect(within(row(/^Leafy at/)).getByText('In the thread with Reem')).toBeTruthy();
    expect(screen.getAllByRole('article', { name: /^(Reem|Leafy) at/ })).toHaveLength(2);
    // what only you saw: folded, marked, never as a message to her
    expect(within(row('Leafy → you · Only you')).getByText(/Add her\?/)).toBeTruthy();
    expect(within(row('You → Leafy · Only you')).getByText('Yes, add her to the Hala team')).toBeTruthy();
    // what went to T3
    const t3 = row('Leafy → you · In T3 · you and the agent');
    expect(within(t3).getByText('In T3 · you and the agent')).toBeTruthy();
    expect(screen.getAllByText('Only you')).toHaveLength(2);
  });

  it("draws people and the companion with the chat app's pictures, initials only without one", () => {
    const { container } = show();
    const faces = (name: string) => [...container.querySelectorAll(`[data-face="${name}"]`)];
    expect(faces('Reem').map((f) => f.getAttribute('data-src'))).toEqual(['https://x/reem.png']);
    expect(faces('You').map((f) => f.getAttribute('data-src'))).toEqual(['https://x/me.png']);
    // no icon saved for the companion: its own mark, never a bare "L"
    expect(faces('Leafy')).toHaveLength(0);
    expect(faces('companion').map((f) => f.getAttribute('data-profile'))).toEqual(['scout', 'scout', 'scout']);
  });

  it("keeps an errand's saved thread (in your DM) as yours: only what was sent to her reads as hers", () => {
    // the live case: Leafy's report and the approval went to your DM, never to Reem's thread
    const dm = (ts: number, text: string): ConversationLine => ({
      ts: String(now + ts * 60),
      who: 'Leafy',
      kind: 'companion',
      avatar: '',
      app: 'slack',
      where: 'DM with Leafy',
      text,
      files: [],
      state: 'said',
      link: '',
      side: 'thread',
      at: now + ts * 60,
    });
    const saved = {
      ...errand,
      where: '#ask-tech', // where she asked (the server reads it from the link to her message)
      conversation: [
        dm(2, "I didn't change anything for Reem. Decision for you: grant it?"),
        dm(3, 'Approve? Grant Reem access'),
      ],
    };
    // as the case page picks them: the saved threads when there are, else the ledger
    const ledger = ledgerLines(saved, 'Reem', 'Leafy', 'slack');
    expect(theirs(saved)).toEqual([]);
    const lines = ledger.thread;
    const talk = privateTalk(saved);
    render(
      <MemoryRouter>
        <Conversation t={saved} lines={lines} talk={talk} agent={[]} events={[]} me="Leafy" who="Reem" link="" profile="scout" />
      </MemoryRouter>,
    );
    expect(screen.getByRole('region', { name: 'The conversation in #ask-tech' })).toBeTruthy();
    expect(screen.getByText(/Reem saw 2 of 4 messages/)).toBeTruthy();
    expect(screen.getAllByText('In the thread with Reem')).toHaveLength(2); // her ask and the reply to her
    expect(within(row(/^Leafy at/)).getByText('Done: you have access now.')).toBeTruthy();
    const mine = screen.getAllByRole('article', { name: 'Leafy → you · Only you' });
    expect(mine.map((r) => r.textContent)).toEqual([
      expect.stringContaining("I didn't change anything for Reem"),
      expect.stringContaining('Approve? Grant Reem access'),
    ]);
  });

  it("uses the companion's own icon once the chat app has one", () => {
    const { container } = show({ people: {}, companion: 'https://x/leafy.png', owner: '' });
    const leafy = [...container.querySelectorAll('[data-face="Leafy"]')].map((f) => f.getAttribute('data-src'));
    expect(leafy).toEqual(['https://x/leafy.png', 'https://x/leafy.png', 'https://x/leafy.png']);
    expect(container.querySelector('[data-face="Reem"]')?.getAttribute('data-src')).toBe(''); // her initials
  });
});
