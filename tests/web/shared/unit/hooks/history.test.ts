import { guardSheets } from '@/shared/hooks/history';

const tick = (ms = 30) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const marked = () => (window.history.state as { hubSheet?: boolean } | null)?.hubSheet === true;

/** The sheet up has taken its entry. */
const taken = () =>
  vi.waitFor(() => {
    expect(marked()).toBe(true);
  });

/** No sheet's entry is left. */
const givenBack = () =>
  vi.waitFor(() => {
    expect(marked()).toBe(false);
  });

/** A sheet as the kit draws one: modal, and closed by Escape unless it refuses. */
function sheet({ refuses = false } = {}) {
  const el = document.createElement('div');
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  const escape = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !refuses) el.dataset.closed = '';
  };
  document.addEventListener('keydown', escape);
  document.body.append(el);
  return {
    el,
    close: () => {
      el.dataset.closed = '';
    },
    remove: () => {
      document.removeEventListener('keydown', escape);
      el.remove();
    },
  };
}

describe('a sheet and back', () => {
  let unguard: () => void;
  let routerHeard: number;
  const router = () => {
    routerHeard += 1;
  };
  let steps: number;
  const stepped = () => {
    steps += 1;
  };
  // back, once the browser has taken the step
  const back = async () => {
    const before = steps;
    window.history.back();
    await vi.waitFor(() => {
      expect(steps).toBeGreaterThan(before);
    });
  };
  const sheets: { remove: () => void }[] = [];
  const open = (o?: { refuses?: boolean }) => {
    const s = sheet(o);
    sheets.push(s);
    return s;
  };

  beforeEach(async () => {
    window.history.replaceState({ usr: null, key: 'page', idx: 1 }, '', '/agents/admin');
    steps = 0;
    // before the guard, which keeps some steps from everyone after it
    window.addEventListener('popstate', stepped, true);
    unguard = guardSheets();
    routerHeard = 0;
    // the router listens after the guard, as boot installs them
    window.addEventListener('popstate', router);
    await tick();
  });

  afterEach(async () => {
    for (const s of sheets.splice(0)) s.remove();
    await givenBack();
    await tick();
    window.removeEventListener('popstate', stepped, true);
    window.removeEventListener('popstate', router);
    unguard();
  });

  it('takes an entry while a sheet is up, and back closes the sheet without the router hearing of it', async () => {
    const s = open();
    await taken();
    expect(window.history.state).toMatchObject({ key: 'page', hubSheet: true });
    await back();
    expect(s.el.dataset.closed).toBe('');
    expect(window.history.state).toMatchObject({ key: 'page' });
    expect(window.history.state).not.toHaveProperty('hubSheet');
    expect(window.location.pathname).toBe('/agents/admin');
    expect(routerHeard).toBe(0);
  });

  it('gives the entry back when the sheet closes by itself', async () => {
    const s = open();
    await taken();
    s.close();
    await givenBack();
    expect(window.history.state).not.toHaveProperty('hubSheet');
    expect(routerHeard).toBe(0);
  });

  it('a page opened from inside a sheet takes the sheet’s entry: back then returns to the page under it', async () => {
    const s = open();
    await taken();
    const withSheet = window.history.length;
    window.history.pushState({ usr: null, key: 'next', idx: 2 }, '', '/agents/admin/accounts');
    s.close();
    await tick();
    expect(window.history).toHaveLength(withSheet);
    expect(window.history.state).toMatchObject({ key: 'next' });
    await back();
    expect(window.history.state).toMatchObject({ key: 'page' });
    expect(routerHeard).toBe(1);
  });

  it('the router’s writes as a sheet closes go through at once, and the new page takes the sheet’s entry', async () => {
    const s = open();
    await taken();
    // as creating a board does: the sheet closes, the address is tidied, then the new board opens
    s.close();
    await Promise.resolve();
    window.history.replaceState({ usr: null, key: 'tidied', idx: 1 }, '', '/agents/admin?tidied');
    // the router reads the address right after it writes it
    expect(window.location.search).toBe('?tidied');
    window.history.pushState({ usr: null, key: 'made', idx: 2 }, '', '/docket/PO');
    expect(window.location.pathname).toBe('/docket/PO');
    await tick();
    expect(window.location.pathname).toBe('/docket/PO');
    expect(window.history.state).toMatchObject({ key: 'made' });
    await back();
    expect(window.location.pathname).toBe('/agents/admin');
    expect(window.history.state).not.toHaveProperty('hubSheet');
  });

  it('a sheet that refuses to close takes its entry again', async () => {
    const s = open({ refuses: true });
    await taken();
    await back();
    await taken();
    expect(s.el.dataset.closed).toBeUndefined();
    expect(window.history.state).toMatchObject({ hubSheet: true });
  });

  it('the page under a sheet changing its address keeps one entry for the page', async () => {
    const s = open();
    await taken();
    const withSheet = window.history.length;
    window.history.replaceState({ usr: null, key: 'renamed', idx: 1 }, '', '/agents/admin?tab=x');
    await tick();
    // back off the sheet's entry first, then in the page's place; the sheet, still up, takes a new one
    expect(window.location.search).toBe('?tab=x');
    expect(window.history.state).toMatchObject({ key: 'renamed', hubSheet: true });
    expect(window.history).toHaveLength(withSheet);
    s.close();
    await givenBack();
    expect(window.history.state).toMatchObject({ key: 'renamed' });
    expect(window.history.state).not.toHaveProperty('hubSheet');
    expect(routerHeard).toBe(0);
  });
});
