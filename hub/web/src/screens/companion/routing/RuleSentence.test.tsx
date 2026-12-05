import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { Companion, Routing, RoutingTry, Rule } from '../../../api/types';
import type { RuleDraft } from '../../../lib/routing';
import { RuleSentence } from './RuleSentence';
import { Rules } from './Rules';

const where = { to: 'telegram' as const, origin: false, why: 'rule "Reviews"' };
const mocks = vi.hoisted(() => ({ asked: [] as unknown[], tried: [] as unknown[], wide: true, first: 'a1' as string | null }));
vi.mock('../../../api/queries', () => ({
  useRoutingTry: (_name: string, example: unknown) => {
    mocks.tried.push(example);
    const data: RoutingTry = {
      ...where,
      notices: { approval: where, question: where, finished: where, failed: where, review: where },
      first: { notify: mocks.first, instructions: null, approval: null, post: null },
    };
    return { data, isError: false };
  },
}));
vi.mock('../../../api/useAct', () => ({
  useAct: () => (url: string, body: unknown) => {
    mocks.asked.push([url.replace('/api/companions/scout/', ''), body]);
    return Promise.resolve(true);
  },
}));
vi.mock('../../../lib/useMedia', () => ({ useWide: () => mocks.wide }));

const settle = () =>
  act(
    () =>
      new Promise((resolve) => {
        setTimeout(resolve, 0);
      }),
  );

const d = {
  name: 'scout',
  display: 'Scout',
  channels: [{ id: 'C1', name: 'reviews', member: true, app: 'slack' }],
} as unknown as Companion;
const saved = (over: Partial<Rule> = {}): Rule => ({
  id: 'a1',
  position: 0,
  enabled: true,
  note: 'Reviews',
  match: { work: ['review'], came_in_on: 'slack' },
  action: { do: 'notify', to: 'telegram' },
  ...over,
});
const routing = (rules: Rule[] = []): Routing => ({
  notices: { approval: 'origin', question: 'origin', finished: 'origin', failed: 'origin', review: 'origin' },
  rules,
  broken: [],
  apps: ['slack', 'telegram'],
  home: 'slack',
});

function Builder({ start, seen }: { start: RuleDraft; seen: RuleDraft[] }) {
  const [rule, setRule] = useState(start);
  return (
    <RuleSentence
      d={d}
      r={routing()}
      rule={rule}
      onChange={(next) => {
        seen.push(next);
        setRule(next);
      }}
    />
  );
}

async function pick(user: ReturnType<typeof userEvent.setup>, token: string, choice: string, role = 'menuitemradio') {
  await user.click(screen.getByRole('button', { name: token }));
  await settle();
  await user.click(screen.getByRole(role, { name: choice }));
  await settle();
}

beforeEach(() => {
  mocks.asked = [];
  mocks.tried = [];
  mocks.wide = true;
  mocks.first = 'a1';
});

describe('the rule sentence', () => {
  const blank: RuleDraft = { match: {}, action: { do: 'notify', to: 'home' }, note: '', enabled: true };

  it('reads every part, the ones left at any too', () => {
    render(<Builder start={blank} seen={[]} />);
    for (const name of [
      'Who asked: anyone',
      'What kind of work: anything',
      'Where it came in: anywhere',
      'Words in the request: about anything',
      'Project folder: in any folder',
      'What it does: send its notices',
      'Where its notices go: home (Slack)',
    ])
      expect(screen.getByRole('button', { name })).toBeTruthy();
  });

  it('changes one part per token, in words that fit', async () => {
    const user = userEvent.setup();
    const seen: RuleDraft[] = [];
    render(<Builder start={blank} seen={seen} />);
    await pick(user, 'Who asked: anyone', 'You');
    expect(seen.at(-1)?.match).toEqual({ by: 'owner' });
    expect(screen.getByText(/ask for/)).toBeTruthy();
    await pick(user, 'Where it came in: anywhere', 'In Telegram');
    expect(seen.at(-1)?.match).toEqual({ by: 'owner', came_in_on: 'telegram' });
    await pick(user, 'Who asked: you', 'Anyone');
    expect(seen.at(-1)?.match).toEqual({ came_in_on: 'telegram' });
  });

  it('picks several kinds of work, and anything again', async () => {
    const user = userEvent.setup();
    const seen: RuleDraft[] = [];
    render(<Builder start={blank} seen={seen} />);
    await pick(user, 'What kind of work: anything', 'A review', 'menuitemcheckbox');
    expect(seen.at(-1)?.match).toEqual({ work: ['review'] });
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'A task' }));
    await settle();
    expect(seen.at(-1)?.match).toEqual({ work: ['task', 'review'] });
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Anything' }));
    await settle();
    expect(seen.at(-1)?.match).toEqual({});
  });

  it('takes typed words from a card, and an action with what it needs', async () => {
    const user = userEvent.setup();
    const seen: RuleDraft[] = [];
    render(<Builder start={blank} seen={seen} />);
    await user.click(screen.getByRole('button', { name: 'Words in the request: about anything' }));
    await settle();
    await user.type(screen.getByRole('textbox', { name: 'Words in the request' }), 'invoice, bill{Enter}');
    await settle();
    expect(seen.at(-1)?.match).toEqual({ words: ['invoice', 'bill'] });
    expect(screen.getByRole('button', { name: 'Words in the request: mentioning “invoice” or “bill”' })).toBeTruthy();
    await pick(user, 'What it does: send its notices', 'Post its result');
    expect(seen.at(-1)?.action).toEqual({ do: 'post', channel: 'C1' });
    expect(screen.getByRole('button', { name: 'Which channel: #reviews' })).toBeTruthy();
    await pick(user, 'What it does: post its result', 'Add instructions');
    expect(screen.getByRole('button', { name: 'Its instructions: write them' })).toBeTruthy();
  });
});

describe('the rules', () => {
  it('offers rules to start from, each added in one tap', async () => {
    const user = userEvent.setup();
    render(<Rules d={d} r={routing()} />);
    expect(screen.getByText(/No rules yet/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Add “Reviews to #reviews”' }));
    expect(mocks.asked).toEqual([
      [
        'rule',
        { match: { work: ['review'] }, action: { do: 'post', channel: 'C1' }, note: 'Reviews to #reviews', enabled: true },
      ],
    ]);
  });

  it('saves a token change in place on a wide screen, and says what the rule does right now', async () => {
    const user = userEvent.setup();
    render(<Rules d={d} r={routing([saved()])} />);
    const rules = screen.getByRole('list', { name: 'Rules' });
    expect(within(rules).getByText('Right now its notices go to Telegram.')).toBeTruthy();
    await pick(user, 'Where its notices go: Telegram', 'Home (Slack)');
    expect(mocks.asked).toEqual([
      ['rule', { id: 'a1', match: saved().match, action: { do: 'notify', to: 'home' }, note: 'Reviews', enabled: true }],
    ]);
    expect(mocks.tried[0]).toMatchObject({ origin: 'slack', work: 'review', rule: { id: 'a1' } });
  });

  it('warns when an earlier rule decides instead', () => {
    mocks.first = 'a1';
    render(<Rules d={d} r={routing([saved(), saved({ id: 'b2', position: 1, note: '' })])} />);
    expect(screen.getByText('Rule “Reviews” comes first, so this one never applies. Drag it higher.')).toBeTruthy();
  });

  it('turns a rule off with its switch', async () => {
    const user = userEvent.setup();
    render(<Rules d={d} r={routing([saved()])} />);
    await user.click(screen.getByRole('switch', { name: 'Reviews on' }));
    expect(mocks.asked).toEqual([['rule', expect.objectContaining({ id: 'a1', enabled: false })]]);
  });

  it('opens a rule in a sheet on a phone, and saves it together', async () => {
    mocks.wide = false;
    const user = userEvent.setup();
    render(<Rules d={d} r={routing([saved()])} />);
    expect(screen.queryByRole('button', { name: /^Who asked/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Edit Reviews' }));
    await settle();
    const sheet = screen.getByRole('dialog', { name: 'Edit Reviews' });
    await pick(user, 'Who asked: anyone', 'Someone else');
    expect(mocks.asked).toEqual([]);
    expect(mocks.tried.at(-1)).toMatchObject({ rule: { id: 'a1', match: { by: 'person' } } });
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    expect(mocks.asked).toEqual([['rule', expect.objectContaining({ id: 'a1', match: { ...saved().match, by: 'person' } })]]);
  });

  it('moves a rule from the keyboard: Space picks it up, the arrows move it, Space drops it', async () => {
    const user = userEvent.setup();
    render(<Rules d={d} r={routing([saved(), saved({ id: 'b2', position: 1, note: 'Second' })])} />);
    act(() => {
      screen.getByRole('button', { name: 'Move Second' }).focus();
    });
    await user.keyboard(' ');
    await user.keyboard('{ArrowUp}');
    await user.keyboard(' ');
    await settle();
    expect(mocks.asked).toEqual([['rule-move', { id: 'b2', up: true }]]);
  });
});
