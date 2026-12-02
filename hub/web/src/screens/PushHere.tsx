import { useEffect, useState } from 'react';
import { canPush, installed, onIos, pushing, startPush, stopPush } from '../api/push';
import { useFeedback } from '../lib/feedback';
import { Card } from '../ui/Card';
import { Switch } from '../ui/controls';
import { Section } from '../ui/page';
import { Setting, Settings } from '../ui/Settings';
import { Note } from '../ui/text';

/** Web push on this device for what needs you: one notification per case, never the message, a tap opens it. On an
 * iPhone only the hub opened from the Home Screen gets them; a Safari tab says how. */
export function PushHere() {
  const { toast } = useFeedback();
  const [on, setOn] = useState<boolean | null>(null);
  const able = canPush() && !(onIos() && !installed());
  useEffect(() => {
    if (able)
      void pushing().then(setOn, () => {
        setOn(false);
      });
  }, [able]);
  const toggle = async () => {
    try {
      toast(on ? await stopPush() : await startPush());
      setOn(!on);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <Section title="On this device" sub="A notification when something needs you: who and where, never the message.">
      <Card>
        {able ? (
          <Settings>
            <Setting
              label="Notify me here"
              help="One per case, replaced as it changes; a tap opens the decision. The app icon counts what waits."
            >
              <Switch on={!!on} label="Notify me here" onToggle={toggle} />
            </Setting>
          </Settings>
        ) : (
          <Settings>
            <Setting label="Not in this browser">
              <Note>
                {onIos()
                  ? 'On an iPhone, notifications need the hub on your Home Screen: in Safari tap Share, then Add to Home Screen, open it from there and turn them on here. In a Safari tab, Slack or Telegram tell you instead.'
                  : 'This browser can’t show notifications for the hub. Slack or Telegram tell you instead.'}
              </Note>
            </Setting>
          </Settings>
        )}
      </Card>
    </Section>
  );
}
