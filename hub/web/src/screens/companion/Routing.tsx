import { useCompanionRouting } from '../../api/queries';
import type { Companion, NoticeKind, Routing as Data } from '../../api/types';
import { useAct } from '../../api/useAct';
import { NOTICE_KINDS, destinations } from '../../lib/routing';
import { Loading, Section } from '../../ui/page';
import { List, Row } from '../../ui/Row';
import { Select } from '../../ui/Select';

/** Where its notices to you go. Answers always stay in the conversation they were asked in. */
export function Routing({ d }: { d: Companion }) {
  const routing = useCompanionRouting(d.name).data;
  if (!routing) return <Loading />;
  return <Notices d={d} r={routing} />;
}

/** One row per kind of notice, each with where it goes. */
function Notices({ d, r }: { d: Companion; r: Data }) {
  const act = useAct();
  const options = destinations(r);
  return (
    <Section
      title="Notices"
      icon="bell"
      named
      sub={`Where ${d.display} tells you things. Its answers always stay in the conversation they were asked in.`}
    >
      <List>
        {(Object.keys(NOTICE_KINDS) as NoticeKind[]).map((kind) => (
          <Row
            key={kind}
            flat
            wrap
            title={NOTICE_KINDS[kind].label}
            detail={NOTICE_KINDS[kind].about}
            actions={
              <Select
                label={`Where ${NOTICE_KINDS[kind].label.toLowerCase()} go`}
                value={r.notices[kind]}
                options={options}
                onChange={(dest) => act(`/api/companions/${d.name}/notice`, { kind, dest })}
              />
            }
          />
        ))}
      </List>
    </Section>
  );
}
