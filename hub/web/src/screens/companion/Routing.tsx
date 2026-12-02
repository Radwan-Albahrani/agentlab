import { useCompanionRouting } from '../../api/queries';
import type { Companion } from '../../api/types';
import { Stack } from '../../ui/layout';
import { Loading } from '../../ui/page';
import { Notices } from './routing/Notices';
import { Rules } from './routing/Rules';
import { TryIt } from './routing/TryIt';

/** Where its notices to you go, the rules that decide for some work, and an example to try them on. Answers always
 * stay in the conversation they were asked in. */
export function Routing({ d }: { d: Companion }) {
  const routing = useCompanionRouting(d.name).data;
  if (!routing) return <Loading />;
  return (
    <Stack gap="lg">
      <Notices d={d} r={routing} />
      <Rules d={d} r={routing} />
      <TryIt d={d} r={routing} />
    </Stack>
  );
}
