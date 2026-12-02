# parity (checks only, removed at cutover)

Runs the same HTTP and CLI cases against the Python and the TypeScript build of a part while both exist: gate
`/verify` decisions per access mode, hub scope (who gets 403), Accounts and bridge routes against a fake T3, agentctl
`--json` results and rendered files (parsed, with intended differences listed in `expected-diffs.ts`). No Python
source of its own.
