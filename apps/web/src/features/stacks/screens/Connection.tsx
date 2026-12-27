import { useState } from 'react';
import { GlyphTile, Group, press, Row } from '@agentlab/ui';
import { useOutages, type Outage } from '@/shared/api/outages';
import { dayAndTime, duration, plural } from '@/shared/utils/format';

const SHOWN = 3;

const said = (o: Outage) => {
  if (o.to === undefined) return 'No answer yet';
  if (o.restarted === true) return 'The hub restarted';
  if (o.restarted === false) return 'The hub was up'; // the footer says what that means
  return 'Cause not known';
};

const FOOTER =
  'Times the hub couldn’t be opened here. “The hub was up” means the problem was between this device and it. Kept in this browser only.';

/** When this device couldn't open the hub, and whether the hub was up meanwhile. */
export function Connection() {
  const list = useOutages().data;
  const [all, setAll] = useState(false);
  if (!list) return null;
  const shown = all ? list : list.slice(0, SHOWN);
  return (
    <Group header="This device's connection" footer={FOOTER}>
      {shown.map((o) => (
        <Row
          key={o.from}
          icon={<GlyphTile icon={o.restarted ? 'server' : 'alert'} tone={o.restarted ? undefined : 'warn'} />}
          title={dayAndTime(o.from)}
          detail={said(o)}
          value={duration((o.to ?? o.last) - o.from)}
          wrap // a long duration leaves a narrow phone no room for the time on one line
        />
      ))}
      {list.length === 0 && <Row icon={<GlyphTile icon="check" />} title="No outages recorded" />}
      {list.length > SHOWN && (
        <Row
          icon={<GlyphTile icon="clock" />}
          title={all ? 'Show fewer' : `Show all ${plural(list.length, 'outage')}`}
          render={press(() => {
            setAll(!all);
          })}
        />
      )}
    </Group>
  );
}
