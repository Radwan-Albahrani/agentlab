import { keysFor, startLive } from '@/shared/api/live';

describe('what a changed screen refetches', () => {
  it("a Docket topic refetches Docket's pages, and the inbox refetches the inbox, Needs you and the menu", () => {
    expect(keysFor('docket:person')).toEqual([['docket']]);
    expect(keysFor('docket:inbox')).toEqual([['docket', 'inbox'], ['overview'], ['nav']]);
  });

  it('what can change what waits on a person also refetches Needs you and the menu', () => {
    for (const topic of ['run', 'issue', 'jobs', 'agent', 'board'])
      expect(keysFor(`docket:${topic}`)).toEqual([['docket'], ['overview'], ['nav']]);
    expect(keysFor('docket')).toEqual([['docket'], ['overview'], ['nav']]);
  });

  it("a companion's page refetches its own queries, and Home its tiles", () => {
    expect(keysFor('companion:scout')).toContainEqual(['companion-tasks', 'scout']);
    expect(keysFor('overview')).toContainEqual(['agents']);
  });
});

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
});

test('the first time the change stream opens, what the page opened with is read once behind it', () => {
  const opened: (() => void)[] = [];
  const closed = vi.fn<() => void>();
  class Stream {
    addEventListener(kind: string, act: () => void) {
      if (kind === 'open') opened.push(act);
    }
    close() {
      closed();
    }
  }
  vi.stubGlobal('EventSource', Stream);
  const read = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
  const client = { getQueryCache: () => ({ subscribe: () => () => undefined }), invalidateQueries: read };
  stop = startLive(client as unknown as Parameters<typeof startLive>[0]);
  opened[0]?.();
  opened[0]?.(); // the browser reconnected
  expect(read.mock.calls).toEqual([[{ type: 'active' }, { cancelRefetch: false }]]);
  stop();
  stop = undefined;
  expect(closed).toHaveBeenCalledTimes(1);
  document.dispatchEvent(new Event('visibilitychange')); // stopped, it no longer listens
  expect(opened).toHaveLength(1);
});
