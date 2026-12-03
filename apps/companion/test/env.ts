// Fake secrets and folders, set before anything imports config.ts (it reads them once): every test file imports this
// first, through harness.ts. COMPANION_APPS stays as the suite runner set it (suites.test.ts), else Slack alone.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ROOT = process.env['COMPANION_TEST_ROOT'] ?? mkdtempSync(join(tmpdir(), 'companion-test-'));
process.env['COMPANION_TEST_ROOT'] = ROOT;
for (const sub of ['secrets', 'data', 'files', 't3']) mkdirSync(join(ROOT, sub), { recursive: true });

export const OWNERS = { slack: 'U_OWNER', telegram: '1001', discord: '1100000000000000001' } as const;
const SECRETS: Record<string, string> = {
  'owner.txt': OWNERS.slack,
  'bot-token.txt': 'xoxb-test',
  'app-token.txt': 'xapp-test',
  'user-token.txt': 'xoxp-test',
  'telegram-owner.txt': OWNERS.telegram,
  'telegram-bot-token.txt': '123:TEST-TOKEN',
  'discord-owner.txt': OWNERS.discord,
  'discord-bot-token.txt': 'discord-TEST-TOKEN',
  'whatsapp-gowa.env': 'APP_BASIC_AUTH=companion:secret\nWHATSAPP_WEBHOOK_SECRET=webhook-secret\n',
  'agent-key.txt': 'key',
};
for (const [name, value] of Object.entries(SECRETS)) writeFileSync(join(ROOT, 'secrets', name), value);

process.env['COMPANION_APPS'] ||= 'slack';
process.env['COMPANION_SECRETS'] = join(ROOT, 'secrets');
process.env['COMPANION_DATA'] = join(ROOT, 'data');
process.env['COMPANION_FILES'] = join(ROOT, 'files');
process.env['COMPANION_T3'] = join(ROOT, 't3');
process.env['COMPANION_NAME'] ||= 'Leafy';

export const COMPANION_DIR = join(ROOT, 'data');
// bot/projects.py's route for a message that names no project
export const ROUTE = { project: '/workspace/platform', by: 'default', why: 'nothing named a project' } as const;
