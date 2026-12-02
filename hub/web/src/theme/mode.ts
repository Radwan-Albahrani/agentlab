import { setSolid, setTheme, useShownTheme, useSolid } from 'liquid-glass-ui-sdk';

// The look's two switches, remembered in this browser: light or dark, and glass or solid surfaces (Safari never
// reports Reduce Transparency, so solid is the hub's own setting). The kit applies them to <html>.
export type Scheme = 'dark' | 'light';

const SCHEME = 'hub-theme';
const SOLID = 'hub-solid';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage blocked */
  }
}

export function applyScheme() {
  const scheme = read(SCHEME);
  setTheme(scheme === 'dark' || scheme === 'light' ? scheme : 'system');
  setSolid(read(SOLID) === '1');
}

export function useScheme(): [Scheme, () => void] {
  const shown = useShownTheme();
  const toggle = () => {
    const next = shown === 'dark' ? 'light' : 'dark';
    setTheme(next);
    write(SCHEME, next);
  };
  return [shown, toggle];
}

export function useSolidSurfaces(): [boolean, (on: boolean) => void] {
  const solid = useSolid();
  const choose = (on: boolean) => {
    setSolid(on);
    write(SOLID, on ? '1' : '0');
  };
  return [solid, choose];
}
