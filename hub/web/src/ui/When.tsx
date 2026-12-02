import { ago, exact } from '../lib/format';
import { Peek } from './Button';

/** How long ago, with the exact time a tap (or hover) away. `plain` inside another control, which can't hold a button. */
export function When({ t, plain }: { t: number | null | undefined; plain?: boolean }) {
  if (!t) return null;
  const at = new Date(t * 1000).toISOString();
  return plain ? (
    <time dateTime={at} title={exact(t)}>
      {ago(t)}
    </time>
  ) : (
    <Peek tip={exact(t)}>
      <time dateTime={at}>{ago(t)}</time>
    </Peek>
  );
}
