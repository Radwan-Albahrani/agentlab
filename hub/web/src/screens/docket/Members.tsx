import * as stylex from '@stylexjs/stylex';
import { useNavigate } from 'react-router';
import type { DocketAct } from '../../api/docket';
import type { DocketBoard, DocketBoardRole } from '../../api/types';
import { ROLE_HELP, ROLE_LABEL } from '../../lib/docket';
import { useFeedback } from '../../lib/feedback';
import { useWide } from '../../lib/useMedia';
import { colors, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Segments } from '../../ui/controls';
import { Sheet } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { MoreMenu, PickMenu } from '../../ui/Menu';
import { Section } from '../../ui/page';
import { PickList } from '../../ui/PickList';
import { List, Row } from '../../ui/Row';
import { Avatar, Badge, Tag } from '../../ui/status';
import { Note } from '../../ui/text';
import { When } from '../../ui/When';

const styles = stylex.create({
  body: { display: 'grid', gap: space.xxl, minWidth: 0 },
  note: { margin: 0, fontSize: text.sm, color: colors.muted },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
});

const ROLES: DocketBoardRole[] = ['owner', 'member', 'viewer'];

/** A team board's people: its members and their roles (its owners change them, add people and answer the ones an
 * @mention asked in), and how far the viewer's own agents may go on it. */
export function MembersSheet({ d, open, onClose, act }: { d: DocketBoard; open: boolean; onClose: () => void; act: DocketAct }) {
  const wide = useWide();
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label={`${d.board.name} members`}
      side={wide ? 'wide' : undefined}
    >
      {open && <Members d={d} act={act} onClose={onClose} />}
    </Sheet>
  );
}

function Members({ d, act, onClose }: { d: DocketBoard; act: DocketAct; onClose: () => void }) {
  const navigate = useNavigate();
  const { confirm } = useFeedback();
  const owner = d.board.role === 'owner';
  const board = d.board.id;
  const owners = d.members.filter((m) => m.role === 'owner').length;
  const setRole = (email: string, role: DocketBoardRole) => act('set-member', { board, email, role });
  const remove = async (email: string, name: string) => {
    const self = email === d.me.email;
    const ok = await confirm(
      self
        ? `Leave ${d.board.name}? You stop seeing it until an owner adds you again.`
        : `Remove ${name} from ${d.board.name}? Issues assigned to them stay as they are.`,
      { action: self ? 'Leave' : 'Remove', danger: true },
    );
    if (!ok || !(await act('remove-member', { board, email }))) return;
    if (self) {
      onClose();
      void navigate('/docket');
    }
  };
  const level = (agent: string) => d.grants.find((g) => g.agent === agent && g.owner === d.me.email)?.level ?? 'none';
  return (
    <div {...stylex.props(styles.body)}>
      {owner && d.invites.length > 0 && (
        <Section title="Asked in" icon="at" sub="Someone @mentioned them here: let them in, or not.">
          <Card>
            <List>
              {d.invites.map((i) => (
                <Row
                  key={i.email}
                  lead={<Avatar name={i.email} size={32} />}
                  title={i.email}
                  detail={
                    <>
                      Mentioned by {i.by} · <When t={i.at / 1000} />
                    </>
                  }
                  actions={
                    <>
                      <Button
                        label="Add as member"
                        small
                        variant="primary"
                        onClick={() => act('answer-invite', { board, email: i.email, accept: true, role: 'member' })}
                      />
                      <Button
                        label="Not now"
                        small
                        variant="quiet"
                        onClick={() => act('answer-invite', { board, email: i.email, accept: false })}
                      />
                    </>
                  }
                />
              ))}
            </List>
          </Card>
        </Section>
      )}
      <Section
        title="Members"
        icon="agents"
        right={
          owner &&
          d.people.length > 0 && (
            <PickList
              label="Add a person"
              face={
                <>
                  <Icon name="plus" size={15} />
                  Add
                </>
              }
              faceLabel="Add a person"
              options={d.people.map((p) => ({
                value: p.email,
                label: p.name,
                hint: p.handle ? `@${p.handle}` : undefined,
                icon: <Avatar name={p.name} size={18} />,
                keywords: [p.email, p.handle],
              }))}
              selected={[]}
              onPick={(email) => act('set-member', { board, email, role: 'member' })}
              placeholder="Find a person…"
            />
          )
        }
      >
        <Card>
          <List>
            {d.members.map((m) => {
              const self = m.email === d.me.email;
              const lastOwner = m.role === 'owner' && owners === 1;
              return (
                <Row
                  key={m.email}
                  lead={<Avatar name={m.name} size={32} />}
                  title={self ? `${m.name} (you)` : m.name}
                  detail={m.handle ? `@${m.handle}` : undefined}
                  actions={
                    <>
                      {owner && !lastOwner ? (
                        <PickMenu
                          label={ROLE_LABEL[m.role]}
                          icon="user"
                          value={m.role}
                          options={ROLES.map((r) => ({ value: r, label: `${ROLE_LABEL[r]}: ${ROLE_HELP[r]}` }))}
                          onChange={(role) => {
                            void setRole(m.email, role);
                          }}
                        />
                      ) : (
                        <Tag>{ROLE_LABEL[m.role]}</Tag>
                      )}
                      {(owner || self) && !lastOwner && (
                        <MoreMenu
                          label={`More for ${m.name}`}
                          entries={[
                            {
                              label: self ? 'Leave the board' : `Remove ${m.name}`,
                              icon: 'trash',
                              danger: true,
                              onSelect: () => remove(m.email, m.name),
                            },
                          ]}
                        />
                      )}
                    </>
                  }
                />
              );
            })}
          </List>
        </Card>
        {owner && d.people.length === 0 && <Note>Everyone on the cluster is on this board.</Note>}
      </Section>
      {d.me.agents.length > 0 && (
        <Section title="Your agents here" icon="bot" sub="How far your agents may go on this board through their Docket tools.">
          <Card>
            <List>
              {d.me.agents.map((agent) => (
                <Row
                  key={agent}
                  lead={<Badge name={agent} size="sm" />}
                  title={agent}
                  actions={
                    <Segments
                      label={`What ${agent} may do here`}
                      value={level(agent)}
                      options={[
                        { value: 'none', label: 'Nothing' },
                        { value: 'read', label: 'Read' },
                        ...(d.board.role === 'viewer' ? [] : [{ value: 'work' as const, label: 'Work' }]),
                      ]}
                      onChange={(v) => act('set-grant', { board, agent, level: v })}
                    />
                  }
                />
              ))}
            </List>
          </Card>
          <p {...stylex.props(styles.note)}>
            An issue assigned to your agent is worked whatever this says; it covers what your agent finds and changes on its own.
          </p>
        </Section>
      )}
      {!owner && <p {...stylex.props(styles.row)}>{ROLE_HELP[d.board.role]}</p>}
    </div>
  );
}
