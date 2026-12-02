import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import type { Companion, Routing, Rule } from '../../../api/types';
import { useAct } from '../../../api/useAct';
import { useWide } from '../../../lib/useMedia';
import { missing, moved, templates, type RuleDraft } from '../../../lib/routing';
import { colors, media, radius, space, text } from '../../../theme/tokens.stylex';
import { Button, Pressable } from '../../../ui/Button';
import { Card } from '../../../ui/Card';
import { Switch } from '../../../ui/controls';
import { Sheet } from '../../../ui/Dialog';
import { Field, TextInput } from '../../../ui/inputs';
import { Inline, Stack } from '../../../ui/layout';
import { ContextMenu, MoreMenu, type MenuEntry } from '../../../ui/Menu';
import { Section } from '../../../ui/page';
import { List, Row } from '../../../ui/Row';
import { SortHandle, Sortable } from '../../../ui/Sortable';
import { Text } from '../../../ui/text';
import { RuleSentence, Verdict, nameOf } from './RuleSentence';

const styles = stylex.create({
  rule: { display: 'flex', gap: space.sm, alignItems: 'flex-start', padding: space.lg, minWidth: 0 },
  body: { display: 'grid', gap: space.xs, flex: '1', minWidth: 0 },
  head: { display: 'flex', alignItems: 'center', gap: space.sm, minHeight: 32 },
  grow: { flex: '1', minWidth: 0 },
  title: { fontWeight: 600, fontSize: text.base },
  off: { opacity: 0.62 },
  // the phone's rule: the whole sentence opens its sheet
  open: {
    appearance: 'none',
    display: 'grid',
    gap: space.xxs,
    flex: '1',
    minWidth: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.md,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 4,
  },
  templates: {
    display: 'grid',
    gap: space.md,
    gridTemplateColumns: { default: 'repeat(2, minmax(0, 1fr))', [media.narrow]: 'minmax(0, 1fr)' },
  },
  template: { display: 'grid', gap: space.sm, padding: space.lg, height: '100%', alignContent: 'space-between' },
});

const body = (rule: RuleDraft) => ({
  id: rule.id,
  match: rule.match,
  action: rule.action,
  note: rule.note.trim(),
  enabled: rule.enabled,
});

/** The rules in order: for each kind of action, the first one that is on and matches decides. On a wide screen each
 * token edits its rule in place (and saves); on a phone a rule opens in a sheet. */
export function Rules({ d, r }: { d: Companion; r: Routing }) {
  const act = useAct();
  const wide = useWide();
  const [sheet, setSheet] = useState<RuleDraft | null>(null);
  const [adding, setAdding] = useState<RuleDraft | null>(null);
  // the order a drag left, until the hub's own comes back
  const [dragged, setDragged] = useState<string[] | null>(null);
  const url = (what: string) => `/api/companions/${d.name}/${what}`;
  const ids = r.rules.map((x) => x.id);
  const order = dragged ?? ids;
  const opened = r.rules.find((x) => x.id === sheet?.id);
  const blank: RuleDraft = { match: {}, action: { do: 'notify', to: 'home' }, note: '', enabled: true };

  const save = (rule: RuleDraft, quiet = true) => act(url('rule'), body(rule), { quiet });
  const step = (id: string, up: boolean) => act(url('rule-move'), up ? { id, up } : { id }, { quiet: true });
  // the hub moves a rule one place at a time
  const reorder = async (next: string[]) => {
    const move = moved(order, next);
    if (!move) return;
    setDragged(next);
    for (let i = 0; i < Math.abs(move.by); i++) if (!(await step(move.id, move.by < 0))) break;
    setDragged(null);
  };
  const remove = (rule: Rule, n: number) =>
    act(
      url('rule-delete'),
      { id: rule.id },
      {
        confirm: {
          text: `Delete ${rule.note ? `“${rule.note}”` : `rule ${n + 1}`}? It stops applying at once.`,
          action: 'Delete',
          danger: true,
        },
      },
    );
  const entries = (rule: Rule, n: number): MenuEntry[] => [
    {
      label: 'Edit',
      icon: 'edit',
      onSelect: () => {
        setSheet(rule);
      },
    },
    {
      label: 'Duplicate',
      icon: 'copy',
      onSelect: () => save({ ...rule, id: undefined, note: rule.note && `${rule.note} (copy)` }, false),
    },
    {
      label: 'Move up',
      icon: 'sort',
      disabled: n === 0,
      onSelect: () => step(rule.id, true),
    },
    {
      label: 'Move down',
      icon: 'sort',
      disabled: n === r.rules.length - 1,
      onSelect: () => step(rule.id, false),
    },
    {
      label: rule.enabled ? 'Turn off' : 'Turn on',
      icon: 'power',
      onSelect: () => save({ ...rule, enabled: !rule.enabled }),
    },
    { label: 'Delete', icon: 'trash', danger: true, onSelect: () => remove(rule, n) },
  ];

  return (
    <Section
      title="Rules"
      icon="filter"
      named
      sub="For some work, something else happens. The first rule that is on and fits decides; drag to put one first."
      right={
        <Button
          label="Add a rule"
          icon="plus"
          small
          onClick={() => {
            if (wide) setAdding(blank);
            else setSheet(blank);
          }}
        />
      }
    >
      <Stack gap="md">
        {r.rules.length > 0 && (
          <Sortable
            label="Rules"
            order={order}
            names={(id) => nameOf(r.rules.find((x) => x.id === id) ?? { note: '' }, ids.indexOf(id))}
            onReorder={reorder}
          >
            {(id) => {
              const n = ids.indexOf(id);
              const rule = r.rules[n];
              if (!rule) return null;
              const name = nameOf(rule, n);
              const menu = entries(rule, n);
              return (
                <ContextMenu entries={menu}>
                  <Card overflow>
                    <div {...stylex.props(styles.rule)}>
                      <SortHandle item={id} label={`Move ${name}`} />
                      {wide ? (
                        <div {...stylex.props(styles.body)}>
                          <div {...stylex.props(styles.head)}>
                            <span {...stylex.props(styles.grow, styles.title)}>{name}</span>
                            <Switch
                              on={rule.enabled}
                              label={`${name} on`}
                              onToggle={() => save({ ...rule, enabled: !rule.enabled })}
                            />
                            <MoreMenu label={`${name}: more`} entries={menu} />
                          </div>
                          <div {...stylex.props(!rule.enabled && styles.off)}>
                            <RuleSentence d={d} r={r} rule={rule} onChange={(next) => save(next)} />
                          </div>
                          <Verdict d={d} r={r} rule={rule} />
                        </div>
                      ) : (
                        <>
                          <Pressable
                            look={styles.open}
                            label={`Edit ${name}`}
                            onClick={() => {
                              setSheet(rule);
                            }}
                          >
                            <span {...stylex.props(styles.title)}>{name}</span>
                            <span {...stylex.props(!rule.enabled && styles.off)}>
                              <RuleSentence d={d} r={r} rule={rule} />
                            </span>
                            <Verdict d={d} r={r} rule={rule} />
                          </Pressable>
                          <Switch
                            on={rule.enabled}
                            label={`${name} on`}
                            onToggle={() => save({ ...rule, enabled: !rule.enabled })}
                          />
                        </>
                      )}
                    </div>
                  </Card>
                </ContextMenu>
              );
            }}
          </Sortable>
        )}
        {r.broken.length > 0 && (
          <List>
            {r.broken.map((b) => (
              <Row
                key={b.id}
                flat
                wrap
                tone="warn"
                icon="alert"
                title={b.note || 'A rule'}
                detail={`Left out: ${b.why}`}
                actions={
                  <Button
                    label="Delete"
                    icon="trash"
                    small
                    variant="danger"
                    onClick={() => act(url('rule-delete'), { id: b.id })}
                  />
                }
              />
            ))}
          </List>
        )}
        {adding && (
          <Card overflow>
            <div {...stylex.props(styles.rule)}>
              <div {...stylex.props(styles.body)}>
                <span {...stylex.props(styles.title)}>New rule</span>
                <RuleSentence d={d} r={r} rule={adding} onChange={setAdding} />
                <Verdict d={d} r={r} rule={adding} />
                <Inline end>
                  <TextInput
                    value={adding.note}
                    label="Name"
                    placeholder="Name it (optional)"
                    width="short"
                    onChange={(note) => {
                      setAdding({ ...adding, note });
                    }}
                  />
                  <Button
                    label="Cancel"
                    variant="quiet"
                    small
                    onClick={() => {
                      setAdding(null);
                    }}
                  />
                  <Button
                    label="Add the rule"
                    variant="primary"
                    small
                    disabled={!!missing(adding.action)}
                    hint={missing(adding.action) ?? undefined}
                    onClick={() =>
                      save(adding, false).then((ok) => {
                        if (ok) setAdding(null);
                      })
                    }
                  />
                </Inline>
              </div>
            </div>
          </Card>
        )}
        {r.rules.length === 0 && r.broken.length === 0 && !adding && <Starters d={d} r={r} onAdd={(rule) => save(rule, false)} />}
      </Stack>
      {sheet && (
        <RuleSheet
          d={d}
          r={r}
          rule={sheet}
          onSave={(rule) => save(rule, false)}
          onDelete={opened ? () => remove(opened, ids.indexOf(opened.id)) : undefined}
          onClose={() => {
            setSheet(null);
          }}
        />
      )}
    </Section>
  );
}

/** A few rules to start from, each added in one tap. */
function Starters({ d, r, onAdd }: { d: Companion; r: Routing; onAdd: (rule: RuleDraft) => unknown }) {
  return (
    <Stack gap="sm">
      <Text tone="muted" size="md">
        No rules yet: every notice goes where the settings above say. Start from one of these, or add your own.
      </Text>
      <div {...stylex.props(styles.templates)}>
        {templates(r, d.channels).map((t) => (
          <Card key={t.title}>
            <div {...stylex.props(styles.template)}>
              <Stack gap="xs">
                <span {...stylex.props(styles.title)}>{t.title}</span>
                <RuleSentence d={d} r={r} rule={t.rule} />
              </Stack>
              <Inline end>
                <Button label={`Add “${t.title}”`} icon="plus" small onClick={() => onAdd(t.rule)} />
              </Inline>
            </div>
          </Card>
        ))}
      </div>
    </Stack>
  );
}

/** One rule in a sheet: its name, its sentence of tokens, what it does right now, and on or off; saved together. */
function RuleSheet({
  d,
  r,
  rule,
  onSave,
  onDelete,
  onClose,
}: {
  d: Companion;
  r: Routing;
  rule: RuleDraft;
  onSave: (rule: RuleDraft) => Promise<boolean>;
  onDelete?: () => unknown;
  onClose: () => void;
}) {
  const [x, setX] = useState(rule);
  const lacking = missing(x.action);
  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label={rule.id ? `Edit ${rule.note || 'the rule'}` : 'New rule'}
    >
      <Stack gap="lg">
        <Field label="Name">
          <TextInput
            value={x.note}
            onChange={(note) => {
              setX({ ...x, note });
            }}
            placeholder="Reviews from Slack (optional)"
          />
        </Field>
        <Stack gap="xs">
          <Text weight="semibold">The rule</Text>
          <Text tone="muted" size="md">
            Tap a word to change it.
          </Text>
          <RuleSentence d={d} r={r} rule={x} onChange={setX} />
        </Stack>
        <Verdict d={d} r={r} rule={x} />
        <Inline>
          <Switch
            on={x.enabled}
            label="On"
            onToggle={() => {
              setX({ ...x, enabled: !x.enabled });
            }}
          />
          <Text>{x.enabled ? 'On' : 'Off'}</Text>
        </Inline>
        <Inline end>
          {onDelete && (
            <Button
              label="Delete"
              icon="trash"
              variant="danger"
              onClick={() => {
                onClose();
                void onDelete();
              }}
            />
          )}
          <Button label="Cancel" variant="quiet" onClick={onClose} />
          <Button
            label={rule.id ? 'Save' : 'Add the rule'}
            variant="primary"
            disabled={!!lacking}
            hint={lacking ?? undefined}
            onClick={() =>
              onSave(x).then((ok) => {
                if (ok) onClose();
              })
            }
          />
        </Inline>
      </Stack>
    </Sheet>
  );
}
