import { embedded, tellParent } from '@/shared/api/embed';
import { go, openT3 } from '@/shared/api/t3';
import { asksEmbed, EMBED_KEY, fromParent, shownPath } from '@/shared/utils/embed';

const APP = 't3code://app';

describe('which messages the hub takes from its frame', () => {
  it('a theme or a page, from the desktop’s origin only', () => {
    expect(fromParent(APP, { source: 't3', type: 'theme', scheme: 'dark' })).toEqual({
      source: 't3',
      type: 'theme',
      scheme: 'dark',
    });
    expect(fromParent(APP, { source: 't3', type: 'go', path: '/docket/ENG-7?x=1' })).toEqual({
      source: 't3',
      type: 'go',
      path: '/docket/ENG-7?x=1',
    });
    for (const origin of ['https://evil.example', 't3code://other', 'null', '']) {
      expect([origin, fromParent(origin, { source: 't3', type: 'go', path: '/docket' })]).toEqual([origin, null]);
    }
  });

  it('nothing that is not one of the two, and no address that leaves this hub', () => {
    const bad: unknown[] = [
      null,
      'go',
      {},
      { source: 'other', type: 'go', path: '/docket' },
      { source: 't3', type: 'theme', scheme: 'sepia' },
      { source: 't3', type: 'go', path: 'https://evil.example' },
      { source: 't3', type: 'go', path: '//evil.example/x' },
      { source: 't3', type: 'go', path: String.raw`/\evil.example` },
      { source: 't3', type: 'go', path: 4 },
      { source: 't3', type: 'open', path: '/docket' },
    ];
    for (const message of bad) expect([message, fromParent(APP, message)]).toEqual([message, null]);
  });
});

describe('the address told to the frame', () => {
  it('is the page’s own, without the embed marker', () => {
    expect(shownPath('/docket/ENG-7', '?embed=t3', '')).toBe('/docket/ENG-7');
    expect(shownPath('/docket', '?embed=t3&show=failed', '#top')).toBe('/docket?show=failed#top');
    expect(shownPath('/', '', '')).toBe('/');
  });

  it('asks for embed mode only with ?embed=t3', () => {
    expect([asksEmbed('?embed=t3'), asksEmbed('?x=1&embed=t3'), asksEmbed('?embed=other'), asksEmbed('')]).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});

function framedBy(posted: unknown[]): void {
  Object.defineProperty(window, 'parent', {
    configurable: true,
    value: { postMessage: (message: unknown, target: string) => posted.push([message, target]) },
  });
}

const OWN_PARENT = Object.getOwnPropertyDescriptor(window, 'parent');

afterEach(() => {
  if (OWN_PARENT) Object.defineProperty(window, 'parent', OWN_PARENT); // the window's own again
  sessionStorage.removeItem(EMBED_KEY);
  window.history.replaceState(null, '', '/');
});

describe('embed mode', () => {
  it('starts with ?embed=t3 and stays while this tab navigates', () => {
    expect(embedded()).toBe(false);
    window.history.replaceState(null, '', '/docket?embed=t3');
    expect(embedded()).toBe(true);
    window.history.replaceState(null, '', '/system');
    expect(embedded()).toBe(true);
    expect(sessionStorage.getItem(EMBED_KEY)).toBe('1');
  });

  it('is not on for a page that never asked', () => {
    window.history.replaceState(null, '', '/system?embed=no');
    expect(embedded()).toBe(false);
  });

  it('tells the frame, addressed to the desktop’s origin alone', () => {
    const posted: unknown[] = [];
    framedBy(posted);
    tellParent({ source: 'agentlab', type: 'badge', count: 3 });
    expect(posted).toEqual([[{ source: 'agentlab', type: 'badge', count: 3 }, APP]]);
  });

  it('tells nobody when it is not in a frame', () => {
    const post = vi.spyOn(window, 'postMessage');
    tellParent({ source: 'agentlab', type: 'ready' });
    expect(post).not.toHaveBeenCalled();
  });
});

describe('opening a chat', () => {
  it('in embed mode asks the frame to open it, never another app or tab', () => {
    window.history.replaceState(null, '', '/?embed=t3');
    const posted: unknown[] = [];
    framedBy(posted);
    const to = { app: vi.spyOn(go, 'app'), here: vi.spyOn(go, 'here'), tab: vi.spyOn(go, 'tab') };
    openT3('t3code://threads/env/chat-1', []);
    openT3('/api/agents/sara/t3?to=%2Fthreads%2Fenv%2Fchat-1', []);
    expect(posted).toEqual([
      [{ source: 'agentlab', type: 'open-thread', threadId: 'chat-1', environmentId: 'env' }, APP],
      [{ source: 'agentlab', type: 'open-thread', threadId: 'chat-1', environmentId: 'env' }, APP],
    ]);
    expect([to.app, to.here, to.tab].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it('in embed mode a link that is not a thread opens as it does outside', () => {
    window.history.replaceState(null, '', '/?embed=t3');
    const posted: unknown[] = [];
    framedBy(posted);
    const tab = vi.spyOn(go, 'tab').mockReturnValue(true);
    openT3('/api/agents/sara/t3', []);
    expect(posted).toEqual([]);
    expect(tab).toHaveBeenCalledTimes(1);
  });
});
