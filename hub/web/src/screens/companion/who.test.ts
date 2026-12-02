import { describe, expect, it } from 'vitest';
import type { SettingField } from '../../api/types';
import { summaryOf } from './CompanionSettings';
import { appOf, whoByChannel } from '../../lib/who';

const mode: SettingField = {
  key: 'mode',
  label: 'When it takes work',
  type: 'choice',
  value: 'tag',
  options: [{ value: 'tag', label: 'Restricted' }],
};
const access: SettingField = {
  key: 'access',
  label: 'People who can give it work',
  type: 'people',
  value: ['U_ALI', '3003', '491701234567@s.whatsapp.net'],
  options: [
    { value: 'U_ALI', label: 'Ali' },
    { value: '3003', label: 'Salah (Telegram)' },
  ],
};
const requests: SettingField = {
  key: 'requests_channel',
  label: 'Requests channel',
  type: 'text',
  source: 'channels',
  value: 'C1',
};

describe('who can use it, by chat app', () => {
  it('tells apps apart by their ids', () => {
    expect(['U1', '-100123', '42', '1@lid', '4917@s.whatsapp.net'].map(appOf)).toEqual([
      'slack',
      'telegram',
      'telegram',
      'whatsapp',
      'whatsapp',
    ]);
  });

  it('gives each app its own people, and Slack the mode and the requests channel', () => {
    const groups = whoByChannel([mode, access, requests], ['slack', 'telegram', 'whatsapp']);
    expect(groups.map((g) => [g.title, g.fields.map((f) => f.key)])).toEqual([
      ['Who can use it on Slack', ['mode', 'access', 'requests_channel']],
      ['Who can use it on Telegram', ['access']],
      ['Who can use it on WhatsApp', ['access']],
    ]);
    expect(groups.map((g) => g.fields.find((f) => f.key === 'access')?.value)).toEqual([
      ['U_ALI'],
      ['3003'],
      ['491701234567@s.whatsapp.net'],
    ]);
    const summary = groups[0]!.fields.map((f) => summaryOf(f, [{ id: 'C1', name: 'leafy-requests', member: true }])).join(' · ');
    expect(summary).toBe('Restricted · you + 1 person · Requests: #leafy-requests');
  });

  it('shows only the apps it is on; without Slack the requests channel is the next app’s', () => {
    const groups = whoByChannel([access, requests], ['whatsapp', 'telegram']);
    expect(groups.map((g) => [g.app, g.fields.map((f) => f.key)])).toEqual([
      ['whatsapp', ['access']],
      ['telegram', ['access', 'requests_channel']],
    ]);
  });
});
