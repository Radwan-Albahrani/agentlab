import type { DocketBoard, DocketBoardSummary, DocketLinear, DocketStatus } from '../../api/types';
import { digitHint } from '../../ui/PickList';
import { moveQuestion, moveTargets } from './Bulk';
import { scopeOf } from './CommandBar';

const status = (id: string, type: DocketStatus['type']): DocketStatus => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  type,
  color: '#bec2c8',
  position: 0,
  role: null,
  linear: '',
});

const linear = (state: DocketLinear['state'], team = ''): DocketLinear => ({
  state,
  team,
  label: '',
  comments: false,
  note: '',
  at: 0,
  teams: [],
  me: '',
  repair: { state: '', done: 0, total: 0, changed: 0, at: 0, note: '' },
});

const board = (kind: 'private' | 'team', sync: DocketLinear, statuses: DocketStatus[]) =>
  ({ board: { kind, linear: sync }, statuses }) as unknown as Pick<DocketBoard, 'board' | 'statuses'>;

const summary = (key: string, kind: 'private' | 'team', role: DocketBoardSummary['role']) =>
  ({ key, name: key.toUpperCase(), kind, role }) as DocketBoardSummary;

describe('moving issues to another board', () => {
  const here = board('private', linear('off'), [status('todo', 'unstarted'), status('doing', 'started')]);
  const there = board('team', linear('off'), [status('ready', 'unstarted'), status('working', 'started')]);

  it('says where each status lands and who newly sees them', () => {
    expect(
      moveQuestion(here, [{ status: 'todo' }, { status: 'doing' }, { status: 'todo' }], summary('eng', 'team', 'member'), there),
    ).toBe('Move these 3 issues to ENG? Todo → Ready, Doing → Working. Members of ENG will see these 3 issues.');
  });

  it('warns that they stop syncing with Linear unless the other board syncs the same team', () => {
    const synced = board('team', linear('ok', 't1'), here.statuses);
    expect(moveQuestion(synced, [{ status: 'todo' }], summary('eng', 'team', 'member'), there)).toContain(
      'They stop syncing with Linear (the link stays).',
    );
    const same = board('team', linear('ok', 't1'), there.statuses);
    expect(moveQuestion(synced, [{ status: 'todo' }], summary('eng', 'team', 'member'), same)).toBe(
      'Move this issue to ENG? Todo → Ready.',
    );
  });

  it('offers the viewer’s other boards they can add to', () => {
    const boards = [summary('here', 'team', 'owner'), summary('a', 'team', 'viewer'), summary('b', 'private', 'owner')];
    expect(moveTargets(boards, 'here').map((b) => b.key)).toEqual(['b']);
  });
});

describe('the property menus’ number keys', () => {
  it('numbers the first ten 1 to 9 then 0', () => {
    expect([0, 8, 9, 10].map(digitHint)).toEqual(['1', '9', '0', undefined]);
  });
});

describe('the command bar’s chip', () => {
  it('names the one issue, or how many', () => {
    expect(scopeOf([{ identifier: 'ENG-5' }])).toBe('ENG-5');
    expect(scopeOf([{ identifier: 'ENG-5' }, { identifier: 'ENG-6' }])).toBe('2 issues');
    expect(scopeOf([])).toBe('');
  });
});
