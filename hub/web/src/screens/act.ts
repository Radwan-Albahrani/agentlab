import { useCallback } from 'react';
import { usePost } from '../api/actions';
import { say, sayError, useAsk, type Question } from '../ds';

/** Does something on the hub: asks first when `confirm` is given, then says what the hub said (or why it failed;
 * `refused` takes the reason instead, for a form that shows it by its fields). Resolves true when it was done. */
export function useAct() {
  const post = usePost();
  const ask = useAsk();
  return useCallback(
    async (
      url: string,
      body: Record<string, unknown> = {},
      how: { confirm?: Question; quiet?: boolean; refused?: (why: string) => void } = {},
    ) => {
      if (how.confirm && !(await ask(how.confirm))) return false;
      try {
        const said = await post(url, body);
        if (!how.quiet) say(said);
        return true;
      } catch (e) {
        if (how.refused) how.refused(e instanceof Error ? e.message : String(e));
        else sayError(e);
        return false;
      }
    },
    [post, ask],
  );
}

/** Puts `text` on the clipboard and says so. */
export async function copyText(text: string, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    say(what);
  } catch {
    say('Can’t copy here: select the text instead', { bad: true });
  }
}
