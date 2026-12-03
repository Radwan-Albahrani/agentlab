import { ABSENT, expectedDiffs } from '../src/index.ts';

// The TS Accounts app on a home the Python one left: what it means to do differently on its first start.
export default expectedDiffs([
  {
    path: '["thread-c:turn-1"].state',
    case: 'nudges',
    python: 'failed',
    ts: 'sent',
    why: 'a nudge Python had still to retry becomes a resume job that is due, so it goes at the first start',
  },
  {
    path: '["thread-c:turn-1"].note',
    case: 'nudges',
    python: 'T3 is down',
    ts: '',
    why: 'its "continue" went through this time, so there is no refusal to show',
  },
  {
    path: '["thread-d:turn-1"]',
    case: 'nudges',
    why: 'a nudge Python had already sent is over: the migration leaves it in its backup of nudges.json',
  },
  {
    path: 'docket_tools',
    case: 'settings',
    python: ABSENT,
    ts: ['search_issues', 'get_issue', 'comment'],
    why: "the agent's own chats' Docket tools move from docket.json's mcp_tools into settings.json",
  },
]);
