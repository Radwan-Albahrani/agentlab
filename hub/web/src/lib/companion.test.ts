import type { CaseItem, Event, Poll, Task } from '../api/types';
import {
  askedBy,
  askers,
  chatApp,
  ITEM_PILL,
  PHASE_PILL,
  TASK_PILL,
  itemHistory,
  lineOf,
  ledgerEvents,
  ledgerLines,
  audienceLabel,
  type Audience,
  waitingOnYou,
  delivery,
  sentTo,
  statePill,
  filterTasks,
  pollSummary,
  resumesLabel,
  routeLine,
  slackParts,
  slackPlain,
  taskAge,
  taskWho,
  weekStats,
} from './companion';
import { timeOfDay } from './format';

const now = 1_800_000_000;
const task = (over: Partial<Task>): Task => ({
  id: 'x',
  title: 't',
  kind: 'task',
  requester: '',
  status: 'done',
  waiting: '',
  outcome: '',
  poll: null,
  startedAt: now - 3600,
  endedAt: now - 1800,
  slack: '',
  t3: '',
  party: 'owner',
  phase: 'answered',
  caseLink: '',
  items: [],
  route: null,
  summary: '',
  copied: '',
  clearing: '',
  conversation: [],
  ...over,
});

const item = (over: Partial<CaseItem>): CaseItem => ({ seq: 1, kind: 'in', state: 'received', at: now, history: [], ...over });

describe('cases', () => {
  it('list what waits on you, whatever the phase says (the hub decides which cases need you)', () => {
    const waiting = task({
      id: 'w',
      party: 'colleague',
      phase: 'answered',
      items: [item({ seq: 1 }), item({ seq: 2, kind: 'approval', state: 'awaiting_owner', action: 'Merge' })],
    });
    expect(waitingOnYou(waiting).map((i) => i.seq)).toEqual([2]);
  });

  it('read each message as who to whom and who saw it, keeping your private exchange apart', () => {
    const ask = item({ seq: 1, label: 'Sara' });
    const c = task({ party: 'colleague', items: [ask] });
    expect(lineOf(ask, c, 'Sara', 'Leafy')).toEqual({ from: 'Sara', to: 'Leafy', audience: 'thread' });
    expect(lineOf(item({ private: true }), c, 'Sara', 'Leafy')).toEqual({ from: 'You', to: 'Leafy', audience: 'you' });
    const toYou = { from: 'Leafy', to: 'you', audience: 'you' };
    expect(lineOf(item({ kind: 'final', to: 'case' }), c, 'Sara', 'Leafy')).toEqual(toYou);
    const thread = { from: 'Leafy', to: 'Sara', audience: 'thread' };
    expect(lineOf(item({ kind: 'final', to: 'thread' }), c, 'Sara', 'Leafy')).toEqual(thread);
    const t3 = { from: 'Leafy', to: 'you in T3', audience: 't3' };
    expect(lineOf(item({ kind: 'final', to: 't3' }), c, 'Sara', 'Leafy')).toEqual(t3);
    const out = item({ kind: 'message', to: 'channel', label: '#incidents', state: 'awaiting_owner' });
    expect(lineOf(out, c, 'Sara', 'Leafy')).toEqual({ from: 'Leafy', to: '#incidents', audience: 'elsewhere' });
    expect(lineOf(item({ kind: 'approval' }), c, 'Sara', 'Leafy')).toBeNull();
  });

  it('read an errand as it ran: only its ask and what went to them are theirs, its thread is in your DM', () => {
    const items = [
      item({ seq: 1, label: 'Reem', text: 'Could you grant me access to Treeflow?' }),
      item({ seq: 2, kind: 'final', to: 'thread', text: 'Reem asks for Treeflow access. Add her?', question: true }),
      item({ seq: 3, label: 'Radwan', text: 'Yes, add her' }),
      item({ seq: 4, kind: 'final', to: 't3', text: 'Added Reem to the Hala team.' }),
      item({ seq: 5, kind: 'message', to: 'requester', label: 'Reem', state: 'sent', text: 'Done: you have access.' }),
      item({ seq: 6, kind: 'message', to: 'thread', state: 'sent', text: 'Told Reem.' }),
      item({ seq: 7, kind: 'message', to: 'owner', state: 'sent', side: true, text: 'Still waiting on Treeflow.' }),
    ];
    const errand = task({ party: 'errand', requester: 'Reem', items });
    const seen = items.map((it) => lineOf(it, errand, 'Reem', 'Leafy')?.audience);
    expect(seen).toEqual(['thread', 'you', 'you', 't3', 'thread', 'you', 'you']);
    expect(items.map((it) => lineOf(it, errand, 'Reem', 'Leafy')?.from)[2]).toBe('You'); // your word in its thread
    const lines = ledgerLines(errand, 'Reem', 'Leafy', 'slack');
    expect(lines.thread.map((l) => l.text)).toEqual(['Could you grant me access to Treeflow?', 'Done: you have access.']);
    expect(lines.you.map((l) => l.text)).toEqual(['Reem asks for Treeflow access. Add her?', 'Yes, add her', 'Told Reem.']);
    expect(lines.t3.map((l) => l.text)).toEqual(['Added Reem to the Hala team.']);
    expect(ledgerEvents(errand, 'Reem', 'Leafy').map((i) => i.seq)).toEqual([7]); // the side answer, as an event
    expect(['thread', 'you', 't3'].map((a) => audienceLabel(a as Audience, 'Reem'))).toEqual([
      'In the thread with Reem',
      'Only you',
      'In T3 · you and the agent',
    ]);
    expect(audienceLabel('elsewhere', 'Reem', '#incidents')).toBe('In #incidents');
  });

  it('say how an item got to its state', () => {
    const it = item({
      kind: 'approval',
      state: 'approved',
      history: [
        ['received', now],
        ['awaiting_owner', now],
        ['approved', now],
      ],
    });
    const t = timeOfDay(now);
    expect(itemHistory(it)).toBe(`received ${t} → needs you ${t} → approved ${t}`);
    expect(ITEM_PILL[it.state]).toEqual(['Approved', 'ok']);
    expect(ITEM_PILL.rejected).toEqual(['Declined', 'idle']);
  });
});

describe('companion tasks', () => {
  const tasks = [
    task({ id: 'a', kind: 'errand', status: 'done' }),
    task({ id: 'b', kind: 'task', status: 'failed' }),
    task({ id: 'c', kind: 'errand', status: 'waiting', endedAt: null }),
    task({ id: 'd', kind: 'task', status: 'done', startedAt: now - 30 * 86400 }),
  ];

  it('filters by kind and by status', () => {
    expect(filterTasks(tasks, 'all')).toHaveLength(4);
    expect(filterTasks(tasks, 'errand').map((t) => t.id)).toEqual(['a', 'c']);
    expect(filterTasks(tasks, 'done').map((t) => t.id)).toEqual(['a', 'd']);
    expect(filterTasks(tasks, 'failed').map((t) => t.id)).toEqual(['b']);
    const reviewed = [...tasks, task({ id: 'r', kind: 'review', status: 'done' })];
    expect(filterTasks(reviewed, 'review').map((t) => t.id)).toEqual(['r']);
    expect(filterTasks(reviewed, 'task').map((t) => t.id)).toEqual(['b', 'd']);
  });

  it('counts the last 7 days', () => {
    const sent: Event[] = [
      { at: now - 60, kind: 'sent', title: 'm', to: 'Heba' },
      { at: now - 90, kind: 'sent', title: 'm', to: 'Heba' },
    ];
    const s = weekStats(tasks, sent, now);
    expect(s).toMatchObject({ waiting: 1, taken: 3, errands: 2, plainTasks: 1, done: 1, failed: 1, sent: 2, people: 1 });
  });

  it('shows how long a task took, but not for old ones without an end time', () => {
    expect(taskAge(tasks[0]!, now)).toBe('30 min');
    expect(taskAge(tasks[2]!, now)).toBe('1 h');
    expect(taskAge(task({ endedAt: null, status: 'done' }), now)).toBe('');
    expect(taskAge(task({ status: 'working', startedAt: now - 660, endedAt: now - 480 }), now)).toBe('11 min');
    expect(taskAge(task({ status: 'paused', startedAt: now - 660, endedAt: null }), now)).toBe('11 min');
  });

  it('says when a task paused by a usage limit resumes', () => {
    expect(resumesLabel(null, now)).toBe('resumes when the limit resets');
    expect(resumesLabel(now + 3600, now)).toBe(`resumes ${timeOfDay(now + 3600)}`);
  });
});

describe('taskWho', () => {
  it('says who an errand is for and who started a task', () => {
    expect(taskWho(task({ kind: 'errand', requester: 'Salah' }))).toBe('for Salah');
    expect(taskWho(task({ kind: 'task', requester: 'Salah' }))).toBe('started by Salah');
    expect(taskWho(task({ kind: 'task' }))).toBe('started by you');
  });

  it('reads the audit: where it came from, who approved it, who else asked', () => {
    expect(taskWho(task({ kind: 'task', startedBy: 'Ali', via: 'in a DM', requester: 'Ali' }))).toBe('started by Ali in a DM');
    expect(
      taskWho(
        task({
          kind: 'task',
          startedBy: 'Salah',
          requester: 'Salah',
          via: 'in the requests channel #leafy-requests',
          approvedBy: 'Radwan',
        }),
      ),
    ).toBe('started by Salah in the requests channel #leafy-requests · approved by Radwan');
    expect(taskWho(task({ kind: 'review', startedBy: '', via: 'from the hub', requester: 'Ali' }))).toBe(
      'started by you from the hub · for Ali',
    );
    expect(taskWho(task({ kind: 'errand', requester: 'Salah', via: 'by your tag on their message' }))).toBe(
      'for Salah · by your tag on their message',
    );
  });
});

describe('pollSummary', () => {
  const poll = (votes: number[], open = true): Poll => ({
    id: 'p',
    task: 't',
    open,
    closes: now,
    closed: open ? null : now,
    question: 'Where?',
    channel: '#lunch',
    link: '',
    multiple: true,
    options: votes.map((n, i) => ({
      label: `O${i}`,
      votes: n,
      voters: Array.from({ length: n }, (_, k) => ({ name: `P${k}`, avatar: '' })),
    })),
  });
  it('leads, ties, wins and no votes read as one line', () => {
    expect(pollSummary(poll([2, 1]))).toMatch(/^Leading: O0 · 2 votes · 2 people voted · closes /);
    expect(pollSummary(poll([2, 2]))).toMatch(/^Leading: O0, O1 · 2 votes each · /);
    expect(pollSummary(poll([1, 3], false))).toMatch(/^Winner: O1 · 3 votes · 3 people voted · closed /);
    expect(pollSummary(poll([0, 0]))).toMatch(/^No votes yet · closes /);
  });
});

describe('where a chat started', () => {
  it('names the project under the workspace and why it was chosen', () => {
    const r = { project: '/workspace/netzero-platform/apps/node-api', by: 'named' as const, why: 'the ask names "node-api"' };
    expect(routeLine(r)).toBe('netzero-platform/apps/node-api · named in the ask');
    expect(routeLine({ ...r, project: '/workspace/netzero-platform', by: 'default' })).toBe(
      'netzero-platform · the default project',
    );
  });
});

describe('slack text and who asked', () => {
  it('turns Slack links into parts and labels', () => {
    const s = 'Review posted on <https://github.com/o/r/pull/1#c|o/r#1> · no findings';
    expect(slackParts(s)).toEqual([
      'Review posted on ',
      { url: 'https://github.com/o/r/pull/1#c', label: 'o/r#1' },
      ' · no findings',
    ]);
    expect(slackPlain(s)).toBe('Review posted on o/r#1 · no findings');
    expect(slackPlain('see <https://x.io>')).toBe('see https://x.io');
  });

  it('turns Markdown links into parts and labels', () => {
    const s = 'Review posted on [o/r#5](https://github.com/o/r/pull/5) · [open](https://x.io/a_(b))';
    expect(slackParts(s)).toEqual([
      'Review posted on ',
      { url: 'https://github.com/o/r/pull/5', label: 'o/r#5' },
      ' · ',
      { url: 'https://x.io/a_(b', label: 'open' },
      ')',
    ]);
    expect(slackPlain('Closed · [open](https://x.io)')).toBe('Closed · open');
  });

  it('handles both link forms in one text and leaves other schemes as text', () => {
    const s = '<https://a.io|A> and [B](https://b.io) and [c](javascript:alert(1)) and [d](ftp://x)';
    expect(slackParts(s)).toEqual([
      { url: 'https://a.io', label: 'A' },
      ' and ',
      { url: 'https://b.io', label: 'B' },
      ' and [c](javascript:alert(1)) and [d](ftp://x)',
    ]);
  });

  it('offers anyone, you, then each person, and filters by them', () => {
    const t = (requester: string) => ({ requester }) as Task;
    const tasks = [t(''), t('Sara'), t('Ali'), t('Sara')];
    expect(askers(tasks).map((o) => o.label)).toEqual(['Anyone · 4', 'You · 1', 'Ali · 1', 'Sara · 2']);
    expect(askedBy(tasks, '@Sara')).toHaveLength(2);
    expect(askedBy(tasks, 'me')).toHaveLength(1);
    expect(askedBy(tasks, '*')).toHaveLength(4);
  });
});

describe('deliveries', () => {
  const e = (to: string) => ({ to }) as Event;
  it('tells DMs to people from channels and pull requests', () => {
    expect(sentTo(e('Sara Ali'))).toBe('person');
    expect(sentTo(e('#general'))).toBe('channel');
    expect(sentTo(e('netzerosa/platform#6182'))).toBe('github');
    expect(sentTo(e('app#12'))).toBe('github');
  });

  it('says where once and what it was, without repeating the destination', () => {
    const d = (title: string, to: string, detail = '') => delivery({ at: 0, kind: 'sent', title, to, detail });
    expect(d('Review of netzerosa/platform#6111: no findings · QA verified', 'netzerosa/platform#6111')).toEqual({
      where: 'github',
      to: 'platform#6111',
      link: 'https://github.com/netzerosa/platform/pull/6111',
      what: 'Review',
      note: 'no findings · QA verified',
    });
    expect(d('Message sent to Ali Al-Shaikh by DM', 'Ali Al-Shaikh by DM', '\nHi Ali,\nmore')).toMatchObject({
      where: 'person',
      to: 'Ali Al-Shaikh',
      what: 'Message sent',
      note: 'Hi Ali,',
    });
    expect(d('Product update posted to #product-updates', '#product-updates', 'revision 2')).toMatchObject({
      where: 'channel',
      what: 'Product update posted',
      note: 'revision 2',
    });
    expect(d('Review result for platform#6111', 'Sara', '<https://x|Approved> · clean')).toMatchObject({
      what: 'Review result for platform#6111',
      note: 'Approved · clean',
    });
  });
});

describe('pill tones', () => {
  const tones = (t: Record<string, [string, string]>) => Object.fromEntries(Object.entries(t).map(([k, [, tone]]) => [k, tone]));

  it('map each state to the shared tones', () => {
    expect(tones(PHASE_PILL)).toEqual({
      working: 'info',
      waiting_owner: 'warn',
      waiting_answer: 'warn',
      paused: 'warn',
      answered: 'ok',
      nothing_to_do: 'ok',
      stopped: 'idle',
      failed: 'bad',
    });
    expect(tones(ITEM_PILL)).toEqual({
      received: 'idle',
      awaiting_owner: 'warn',
      approved: 'ok',
      sent: 'ok',
      silent: 'idle',
      applied: 'ok',
      refused: 'bad',
      rejected: 'idle',
      replaced: 'idle',
      withdrawn: 'idle',
      failed: 'bad',
      dry_run: 'idle',
      lost: 'bad',
    });
    expect(tones(TASK_PILL)).toEqual({
      working: 'info',
      waiting: 'warn',
      paused: 'warn',
      done: 'ok',
      failed: 'bad',
      stopped: 'idle',
    });
  });
});

describe('the chat app a companion lives in', () => {
  it('is the app it names, else Slack', () => {
    expect(chatApp(undefined).name).toBe('Slack');
    expect(chatApp('irc').name).toBe('Slack');
    expect(chatApp('slack').icon).toBe('slack');
    expect(chatApp('telegram')).toMatchObject({ name: 'Telegram', icon: 'telegram', made: 'bot', pairing: 'bot' });
    expect(chatApp('whatsapp')).toMatchObject({ name: 'WhatsApp', icon: 'whatsapp', pairing: 'device' });
  });
  it('names the app that is down when disconnected', () => {
    expect(statePill('disconnected', 'WhatsApp')).toEqual(['WhatsApp disconnected', 'warn']);
    expect(statePill('disconnected')).toEqual(['Its chat app disconnected', 'warn']);
    expect(statePill('live', 'WhatsApp')).toEqual(['Live', 'ok']);
    expect(statePill('weird')).toEqual(['Unknown', 'bad']);
  });
});
