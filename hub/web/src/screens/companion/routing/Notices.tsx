import type { Companion, NoticeKind, Routing } from '../../../api/types';
import { useAct } from '../../../api/useAct';
import { NOTICE_KINDS, destChoices } from '../../../lib/routing';
import { Section } from '../../../ui/page';
import { List, Row } from '../../../ui/Row';
import { PickToken, Sentence } from '../../../ui/Token';

/** Where each kind of notice goes, one sentence per kind ("Approvals go to [where the work started]"); a pick saves. */
export function Notices({ d, r }: { d: Companion; r: Routing }) {
  const act = useAct();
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
            title={
              <Sentence>
                {NOTICE_KINDS[kind].label} go to{' '}
                <PickToken
                  question={`Where ${NOTICE_KINDS[kind].label.toLowerCase()} go`}
                  value={r.notices[kind]}
                  options={destChoices(r)}
                  any={r.notices[kind] === 'origin'}
                  onChange={(dest) => act(`/api/companions/${d.name}/notice`, { kind, dest }, { quiet: true })}
                />
              </Sentence>
            }
            detail={NOTICE_KINDS[kind].about}
          />
        ))}
      </List>
    </Section>
  );
}
