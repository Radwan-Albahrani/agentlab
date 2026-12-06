import { createContext, useContext } from 'react';
import type { Decisions } from '../api/actions';
import type { IssuePreset } from '../lib/docket';

/** What every screen can reach in the shell: the palette, the new-issue sheet, and the owner's decisions. */
export interface ShellApi {
  openPalette: () => void;
  newIssue: (preset?: IssuePreset) => void;
  decisions: Decisions;
  /** A sheet of a screen's own is up: the tab bar steps aside. */
  sheetUp: (up: boolean) => void;
  /** A screen's own foot (a pinned composer) on a phone: the tab bar gives it its place, and the live pin steps aside
   * (it would cover the page's own parts). */
  pageFoot: (foot: PageFoot) => void;
}

export type PageFoot = 'none' | 'shut' | 'open';

export const ShellContext = createContext<ShellApi | null>(null);

export function useShell(): ShellApi {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error('useShell outside the shell');
  return shell;
}
