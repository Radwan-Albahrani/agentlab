// One thing told to one person: a web push to each of their devices, and a Bark push to their iPhone when `phone` says so.
import type { ViewServices } from '@/features/display/index.ts';
import type { Ping } from '@/features/push/index.ts';

type Pushes = Pick<ViewServices, 'push' | 'background'>;

export async function tell(
  h: Pushes,
  person: string,
  message: Record<string, unknown> & { tag: string },
  phone?: Ping,
): Promise<void> {
  for (const sub of h.push.subscriptions(person)) {
    await h.background.webPush({ person, endpoint: sub.endpoint, case: message.tag, message });
  }
  if (!phone) return;
  // no phone linked, muted, or one Bark has no push token for: nothing to send
  const s = h.push.settings(person);
  if (s.muted || !s.device_key || s.reregister) return;
  await h.background.bark(phone);
}
