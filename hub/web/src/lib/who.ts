import type { ChatAppId, SettingField } from '../api/types';

/** The chat app a person's or channel's id is of (companion/settings_rule.py app_of): WhatsApp's have an @,
 * Telegram's are numbers, Slack's letters and digits. */
export const appOf = (id: string): ChatAppId => (id.includes('@') ? 'whatsapp' : /^-?\d+$/.test(id) ? 'telegram' : 'slack');

export interface WhoGroup {
  app: ChatAppId;
  fields: SettingField[];
  /** Its people are added by phone number, one at a time (WhatsApp's, which the owner also changes from their phone). */
  byNumber: boolean;
}

/** "Who can use Leafy", one section per chat app the companion is on. The people setting holds every app's people (their
 * ids say whose): each group shows and sets its own app's. The mode and the requests channel are Slack's (its team
 * and dry-run modes); without Slack the requests channel is Telegram's, and WhatsApp has none. */
export function whoByChannel(fields: SettingField[], apps: ChatAppId[]): WhoGroup[] {
  const lead = apps.includes('slack') ? 'slack' : (apps.find((a) => a !== 'whatsapp') ?? apps[0]);
  const forApp = (f: SettingField, app: ChatAppId): SettingField[] => {
    if (f.type === 'people') {
      const ids = Array.isArray(f.value) ? (f.value as string[]) : [];
      const options = f.options?.filter((o) => appOf(o.value) === app);
      return [{ ...f, value: ids.filter((id) => appOf(id) === app), options }];
    }
    return app === lead && !(app === 'whatsapp' && f.source === 'channels') ? [f] : [];
  };
  return apps
    .map((app) => ({ app, byNumber: app === 'whatsapp', fields: fields.flatMap((f) => forApp(f, app)) }))
    .filter((g) => g.fields.length);
}
