// "Try the new hub": a choice this browser keeps. The new hub lives under /next; the classic one everywhere else.

const KEY = 'hub-next';

export const inNext = (path = location.pathname) => path === '/next' || path.startsWith('/next/');

export function nextChosen(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

/** Remembers the choice and opens that hub (a full load: each hub boots its own code). */
export function chooseNext(on: boolean) {
  try {
    localStorage.setItem(KEY, on ? '1' : '0');
  } catch {
    /* storage blocked: the switch still opens it this once */
  }
  location.assign(on ? '/next' : '/');
}
