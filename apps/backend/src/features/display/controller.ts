// The Display page: what the page shows, and the person's choices (an admin's).
import { asString as str } from '@agentlab/platform/utils/json';
import { route, type Route } from '../../hub/routes.ts';
import { answered } from '../../hub/utils/answer.ts';
import { displaySettings } from './utils/page.ts';

export const DISPLAY_ROUTES: readonly Route[] = [
  route('GET', '/api/display', 'display', (v) => displaySettings(v.ctx)),
  route('POST', '/api/display/mode', 'display', async (v, _m, b) => {
    await answered('hub.display.set-mode', v.hub.display.setMode(v.ctx.cluster, str(b['key']), b['value']));
    return 'Saved.';
  }),
  route('POST', '/api/display/presenting', 'display', (v, _m, b) => {
    v.hub.display.setPresenting(b['toggle'] ? !v.hub.display.load().presenting : Boolean(b['on']));
    return 'Done.';
  }),
];
