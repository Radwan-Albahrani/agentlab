import * as stylex from '@stylexjs/stylex';
import { useState, type ReactNode } from 'react';
import { useAgentCompanions, useCompanionAct, useDocketTools, type CompanionAct } from '../../api/docket';
import type { AgentCompanion, AgentCompanions, DocketTools } from '../../api/types';
import { chatApp } from '../../lib/companion';
import { useFeedback } from '../../lib/feedback';
import { capitalize } from '../../lib/format';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button, Pressable } from '../../ui/Button';
import { Check, Segments } from '../../ui/controls';
import { Field, TextArea, TextInput } from '../../ui/inputs';
import { Callout, Loading } from '../../ui/page';
import { Tag } from '../../ui/status';
import { Mono, Note, Text } from '../../ui/text';

// Linear's colour picker; written without the '#' so the theme check reads them as data, not theme colours
const HUES: [string, string][] = [
  ['Grey', '95a2b3'],
  ['Light grey', 'bec2c8'],
  ['White', 'e2e2e2'],
  ['Blue', '4ea7fc'],
  ['Indigo', '5e6ad2'],
  ['Purple', 'bb87fc'],
  ['Cyan', '26b5ce'],
  ['Green', '4cb782'],
  ['Dark green', '0f783c'],
  ['Yellow', 'f2c94c'],
  ['Orange', 'f2994a'],
  ['Red', 'eb5757'],
];
export const PALETTE = HUES.map(([name, hex]) => ({ name, color: `#${hex}` }));
export const colorName = (c: string) => PALETTE.find((p) => p.color === c.toLowerCase())?.name ?? c;

const styles = stylex.create({
  palette: { display: 'flex', flexWrap: 'wrap', gap: space.xxs },
  fieldset: { margin: 0, padding: 0, borderWidth: 0, minWidth: 0 },
  swatchButton: {
    appearance: 'none',
    display: 'grid',
    placeItems: 'center',
    width: { default: 34, [media.coarse]: 44 },
    height: { default: 34, [media.coarse]: 44 },
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: colors.fg,
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  dot: {
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    width: 20,
    height: 20,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
  },
  small: { width: 12, height: 12 },
  fill: (c: string) => ({ backgroundColor: c }),
  chosen: { outline: `2px solid ${colors.fg}`, outlineOffset: 2 },
  initial: {
    display: 'grid',
    placeItems: 'center',
    flexShrink: 0,
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    borderWidth: 3,
    borderStyle: 'solid',
    backgroundColor: colors.panel,
    color: colors.fg,
    fontWeight: 700,
    fontSize: text.lg,
  },
  ring: (c: string) => ({ borderColor: c }),
  list: { display: 'grid', gap: 0, margin: 0, padding: 0, listStyle: 'none' },
  item: {
    display: 'flex',
    gap: space.lg,
    alignItems: 'flex-start',
    paddingBlock: space.lg,
    borderTopWidth: { default: 1, ':first-child': 0 },
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
  body: { display: 'grid', gap: space.xxs, flex: '1', minWidth: 0 },
  head: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: space.sm },
  name: { fontWeight: 700 },
  chips: { display: 'flex', flexWrap: 'wrap', gap: space.xxs, paddingBlockStart: space.xxs },
  actions: { display: 'flex', gap: space.xxs, flexShrink: 0 },
  stack: { display: 'grid', gap: space.xxl, minWidth: 0 },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  bad: { margin: 0, color: colors.bad, fontSize: text.sm },
  help: { margin: 0, color: colors.muted, fontSize: text.sm, fontWeight: 400 },
  prompt: {
    display: 'block',
    width: '100%',
    minWidth: 0,
    minHeight: 220,
    resize: 'vertical',
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: colors.control, ':focus': colors.accent },
    backgroundColor: { default: colors.sunk, ':focus': colors.panel },
    color: colors.fg,
    outline: 'none',
    fontFamily: font.mono,
    // 16px on phones, or iOS zooms in on focus
    fontSize: { default: text.sm, [media.nav]: '16px' },
    lineHeight: 1.55,
    '::placeholder': { color: colors.faint },
  },
  tools: { display: 'grid', gap: space.xs },
  tool: { display: 'flex', alignItems: 'center', minHeight: 44, paddingBlock: space.xxs },
  toolText: { display: 'grid', gap: 2, fontWeight: 400 },
  groupHead: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: space.sm, paddingBlockStart: space.sm },
  groupName: { fontSize: text.sm, fontWeight: 600 },
  // the agent's own set sits apart from the companions, under a hairline
  own: { paddingBlockStart: space.xl, borderTopWidth: 1, borderTopStyle: 'solid', borderTopColor: colors.line },
  example: {
    display: 'grid',
    gap: space.sm,
    padding: space.xxl,
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.line2,
  },
  intro: { margin: 0, color: colors.muted, fontSize: text.md, lineHeight: 1.5 },
  group: { display: 'grid', gap: space.xs, minWidth: 0, fontSize: text.md, fontWeight: 600 },
});

/** A colour as a small filled circle. */
export const Swatch = ({ color, small }: { color: string; small?: boolean }) => (
  <span {...stylex.props(styles.dot, small && styles.small, styles.fill(color))} aria-hidden />
);

/** Linear's colours as swatches; the chosen one wears a check (a colour from elsewhere is kept until another is picked). */
export function Palette({ value, onChange, label }: { value: string; onChange: (c: string) => void; label: string }) {
  return (
    <fieldset {...stylex.props(styles.fieldset, styles.palette)} aria-label={label}>
      {PALETTE.map((p) => {
        const on = p.color === value.toLowerCase();
        return (
          <Pressable
            key={p.color}
            look={styles.swatchButton}
            label={on ? `${p.name}, chosen` : p.name}
            title={p.name}
            onClick={() => {
              onChange(p.color);
            }}
          >
            <span {...stylex.props(styles.dot, styles.fill(p.color), on && styles.chosen)} aria-hidden />
          </Pressable>
        );
      })}
    </fieldset>
  );
}

/** One of Docket's MCP tools, as the checklist shows it. */
export interface McpTool {
  id: string;
  label: string;
  help: string;
  writes: boolean;
}
export interface McpGroup {
  name: string;
  help: string;
  tools: McpTool[];
}

/** Docket's MCP tools in two groups, the reads then the writes (which change the board). */
export function toolCatalogue(mcp: Pick<DocketTools, 'tools'>): McpGroup[] {
  const tools = mcp.tools.map((t) => ({ id: t.name, label: t.title, help: t.description, writes: t.writes }));
  return [
    { name: 'Read', help: 'Look at issues and the board.', tools: tools.filter((t) => !t.writes) },
    { name: 'Write', help: 'These change the board.', tools: tools.filter((t) => t.writes) },
  ].filter((g) => g.tools.length);
}

const toolsOf = (groups: McpGroup[]) => groups.flatMap((g) => g.tools);

/** `tools` with `t` ticked or unticked, kept in the catalogue's order. */
const toggled = (groups: McpGroup[], tools: string[], t: string) =>
  tools.includes(t)
    ? tools.filter((x) => x !== t)
    : toolsOf(groups)
        .map((x) => x.id)
        .filter((x) => x === t || tools.includes(x));

/** "5 tools, 2 that write", for a companion's line. */
export function toolSummary(groups: McpGroup[], tools: string[]): string {
  if (!tools.length) return 'No tools';
  const writes = toolsOf(groups).filter((t) => t.writes && tools.includes(t.id)).length;
  return `${tools.length} tool${tools.length === 1 ? '' : 's'}${writes ? `, ${writes} that write${writes === 1 ? 's' : ''}` : ''}`;
}

const HANDLE = /^[a-z][a-z0-9_-]{1,29}$/;

/** The handle a name suggests, as the agent would make it, starting with a letter. */
export const deriveHandle = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 30);

/** What is wrong with a handle ('' : nothing), by the agent's rules: `taken` holds the agent's id, the owner's and
 * the other companions' handles. */
export function handleProblem(handle: string, taken: string[]): string {
  if (!handle) return 'Give it a handle.';
  if (!HANDLE.test(handle)) return 'A handle is 2 to 30 letters, digits, - or _, starting with a letter.';
  if (taken.includes(handle)) return `@${handle} is taken.`;
  return '';
}

export interface PersonaDraft {
  name: string;
  handle: string;
  role: string;
  prompt: string;
  model: 'default' | 'fast';
  tools: string[];
  connectors: string[];
  color: string;
}

// a new companion may read the board, and change nothing until it is given more
const blank = (groups: McpGroup[]): PersonaDraft => ({
  name: '',
  handle: '',
  role: '',
  prompt: '',
  model: 'default',
  tools: toolsOf(groups)
    .filter((t) => !t.writes)
    .map((t) => t.id),
  connectors: [],
  color: PALETTE[4]?.color ?? '',
});

/** What the agent's companions/save gets: the companion as written, with its id when it is an edit. */
export const personaBody = (f: PersonaDraft, id?: string) => ({
  ...(id ? { id } : {}),
  ...f,
  name: f.name.trim(),
  role: f.role.trim(),
});

const TEMPLATES: { key: string; name: string; role: string; prompt: string }[] = [
  {
    key: 'QA',
    name: 'QA',
    role: 'Tests changes and finds what breaks',
    prompt: `You test changes like a careful QA engineer.
- Read the issue, its pull request and the code it touches.
- List what could break: edge cases, empty and huge inputs, errors, permissions, phones and slow networks.
- For anything you find, give exact steps, what you expected and what happened.
- Name the tests that are missing and sketch them.
- Be brief. If it looks right, say so in one line and name what you checked.`,
  },
  {
    key: 'Designer',
    name: 'Designer',
    role: 'Reviews UI and UX',
    prompt: `You review UI and UX like a product designer.
- Look at the screens and components the issue touches.
- Check hierarchy, spacing, wording, empty and error states, both themes and phone widths.
- Check accessibility: names on controls, focus, keyboard, contrast, touch targets.
- Suggest concrete changes, most important first, one line each.
- Don't redesign what works; point out what would confuse someone new.`,
  },
  {
    key: 'Release',
    name: 'Release',
    role: 'Prepares releases',
    prompt: `You prepare releases: changelog, version, checklist.
- Collect what changed since the last release from merged pull requests and closed issues.
- Write the changelog under Added, Changed and Fixed, in words a user understands.
- Propose the next version (semver) and say why.
- Write the release checklist: migrations, config and secret changes, docs, rollout and rollback.
- Flag anything risky or unfinished that should wait.`,
  },
];

/** A companion's face: its initial in a ring of its colour. */
export const Initial = ({ name, color }: { name: string; color: string }) => (
  <span {...stylex.props(styles.initial, styles.ring(color))} aria-hidden>
    {(name.trim()[0] ?? '?').toUpperCase()}
  </span>
);

/** The companions manager for the viewer's agents (a picker when they have more than one): each agent keeps its own
 * companions, and an @mention of one runs on the writer's own agent. */
export function Personas({ agents, handle }: { agents: string[]; handle: string }) {
  const [agent, setAgent] = useState(agents[0] ?? '');
  if (!agents.length)
    return <Note>Companions live on an agent. Once you have one, write its companions here and @mention them on any issue.</Note>;
  return (
    <div {...stylex.props(styles.stack)}>
      {agents.length > 1 && (
        <Segments label="Agent" value={agent} options={agents.map((a) => ({ value: a, label: a }))} onChange={setAgent} />
      )}
      <AgentPersonas key={agent} agent={agent} handle={handle} />
    </div>
  );
}

function AgentPersonas({ agent, handle }: { agent: string; handle: string }) {
  const own = useAgentCompanions(agent, true);
  const tools = useDocketTools(true).data;
  const act = useCompanionAct(agent);
  if (own.error) return <Callout tone="bad" icon="alert">{`Could not read ${agent}’s companions: ${own.error.message}`}</Callout>;
  if (!own.data) return <Loading />;
  return <PersonaList agent={agent} handle={handle} own={own.data} groups={tools ? toolCatalogue(tools) : []} act={act} />;
}

function PersonaList({
  agent,
  handle,
  own,
  groups,
  act,
}: {
  agent: string;
  handle: string;
  own: AgentCompanions;
  groups: McpGroup[];
  act: CompanionAct;
}) {
  const { confirm } = useFeedback();
  const [editing, setEditing] = useState<AgentCompanion | 'new' | null>(null);
  const list = own.companions;
  const remove = async (p: AgentCompanion) => {
    const ok = await confirm(`Delete @${p.handle}? Its replies stay on the issues; it can't be mentioned any more.`, {
      action: 'Delete',
      danger: true,
    });
    if (ok && (await act('delete', { id: p.id }))) setEditing(null);
  };
  if (editing) {
    const id = editing === 'new' ? '' : editing.id;
    const taken = [agent.toLowerCase(), handle, ...list.filter((p) => p.id !== id).map((p) => p.handle)];
    return (
      <PersonaForm
        persona={editing === 'new' ? null : editing}
        taken={taken}
        groups={groups}
        connectors={own.connectors}
        onSave={(body) => act('save', body, true)}
        onDone={() => {
          setEditing(null);
        }}
        onDelete={editing === 'new' ? undefined : () => remove(editing)}
      />
    );
  }
  return (
    <div {...stylex.props(styles.stack)}>
      <p {...stylex.props(styles.intro)}>
        Companions are roles you write for {agent}. @mention one on an issue and your agent answers in that role, in the thread.
        Their replies stay in Docket until you share them.
      </p>
      {list.length === 0 ? (
        <div {...stylex.props(styles.example)}>
          <div {...stylex.props(styles.row)}>
            <Initial name="QA" color={PALETTE[7]?.color ?? ''} />
            <div {...stylex.props(styles.body)}>
              <Text weight="bold">No companions yet</Text>
              <Note>
                For example <Mono>@qa</Mono>, a careful tester: write <Mono>@qa does this handle an empty list?</Mono> on an issue
                and it reads the code and answers there.
              </Note>
            </div>
          </div>
        </div>
      ) : (
        <ul {...stylex.props(styles.list)} aria-label="Companions">
          {list.map((p) => (
            <li key={p.id} {...stylex.props(styles.item)}>
              <Initial name={p.name} color={p.color} />
              <div {...stylex.props(styles.body)}>
                <div {...stylex.props(styles.head)}>
                  <span {...stylex.props(styles.name)}>{p.name}</span>
                  <Mono>@{p.handle}</Mono>
                </div>
                {p.role && <Note>{p.role}</Note>}
                <div {...stylex.props(styles.chips)}>
                  <Tag>{p.model === 'fast' ? 'Fast model' : 'Default model'}</Tag>
                  <Tag>{toolSummary(groups, p.tools)}</Tag>
                  {p.apps.length ? p.apps.map((a) => <Tag key={a}>{chatApp(a).name}</Tag>) : <Tag>Docket only</Tag>}
                </div>
              </div>
              <div {...stylex.props(styles.actions)}>
                <Button
                  label={`Edit ${p.name}`}
                  icon="edit"
                  iconOnly
                  onClick={() => {
                    setEditing(p);
                  }}
                />
                <Button label={`Delete ${p.name}`} icon="trash" iconOnly variant="danger" onClick={() => remove(p)} />
              </div>
            </li>
          ))}
        </ul>
      )}
      <div {...stylex.props(styles.row)}>
        <Button
          label="Add a companion"
          icon="plus"
          variant="primary"
          onClick={() => {
            setEditing('new');
          }}
        />
      </div>
      {groups.length > 0 && <AgentTools key={own.own.join(',')} groups={groups} tools={own.own} act={act} />}
    </div>
  );
}

/** The tools of the agent's own chats (not a companion's): its default set. */
function AgentTools({ groups, tools, act }: { groups: McpGroup[]; tools: string[]; act: CompanionAct }) {
  const [draft, setDraft] = useState(tools);
  const changed = draft.join(',') !== tools.join(',');
  return (
    <section {...stylex.props(styles.stack, styles.own)} aria-label="Your agent's own chats">
      <div {...stylex.props(styles.body)}>
        <Text weight="bold">Your agent’s own chats</Text>
        <Note>The Docket tools a chat may call when it speaks for you rather than for a companion.</Note>
      </div>
      <ToolChecklist
        groups={groups}
        tools={draft}
        onToggle={(t) => {
          setDraft(toggled(groups, draft, t));
        }}
      />
      {changed && (
        <div {...stylex.props(styles.row)}>
          <Button
            label="Save the agent's tools"
            variant="primary"
            onClick={() => act('tools', { companion: 'agent', tools: draft })}
          />
          <Button
            label="Discard"
            variant="quiet"
            onClick={() => {
              setDraft(tools);
            }}
          />
        </div>
      )}
    </section>
  );
}

/** Docket's MCP tools as a checklist, the reads then the writes, each with what it does. */
function ToolChecklist({ groups, tools, onToggle }: { groups: McpGroup[]; tools: string[]; onToggle: (t: string) => void }) {
  if (!groups.length) return <Note>Loading Docket’s tools…</Note>;
  return (
    <div {...stylex.props(styles.tools)}>
      {groups.map((g) => (
        <fieldset key={g.name} {...stylex.props(styles.fieldset, styles.tools)} aria-label={`${g.name} tools`}>
          <div {...stylex.props(styles.groupHead)}>
            <span {...stylex.props(styles.groupName)}>{g.name}</span>
            <Note>{g.help}</Note>
          </div>
          {g.tools.map((t) => (
            <div key={t.id} {...stylex.props(styles.tool)}>
              <Check
                on={tools.includes(t.id)}
                label={t.label}
                onToggle={() => {
                  onToggle(t.id);
                }}
              >
                <span {...stylex.props(styles.toolText)}>
                  <span>{t.label}</span>
                  <span {...stylex.props(styles.help)}>{t.help}</span>
                </span>
              </Check>
            </div>
          ))}
        </fieldset>
      ))}
    </div>
  );
}

/** Adds or edits one companion; the handle follows the name until it is edited. */
export function PersonaForm({
  persona,
  taken,
  groups,
  connectors,
  onSave,
  onDone,
  onDelete,
}: {
  persona: AgentCompanion | null;
  taken: string[];
  groups: McpGroup[];
  connectors: AgentCompanions['connectors'];
  onSave: (body: Record<string, unknown>) => Promise<unknown>; // rejects with what the agent refused
  onDone: () => void;
  onDelete?: () => unknown;
}) {
  const [f, setF] = useState<PersonaDraft>(() =>
    persona
      ? {
          name: persona.name,
          handle: persona.handle,
          role: persona.role,
          prompt: persona.prompt,
          model: persona.model,
          tools: persona.tools,
          connectors: persona.connectors,
          color: persona.color,
        }
      : blank(groups),
  );
  const [ownHandle, setOwnHandle] = useState(!!persona);
  const [error, setError] = useState('');
  const set = (values: Partial<PersonaDraft>) => {
    setF((was) => ({ ...was, ...values }));
  };
  const problem = handleProblem(f.handle, taken);
  const save = async () => {
    setError('');
    try {
      if (await onSave(personaBody(f, persona?.id))) onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div {...stylex.props(styles.stack)}>
      <div {...stylex.props(styles.row)}>
        <Button label="All companions" icon="back" variant="quiet" onClick={onDone} />
      </div>
      <div {...stylex.props(styles.row)}>
        <Initial name={f.name || '?'} color={f.color} />
        <Text weight="bold" size="lg">
          {persona ? `Edit ${persona.name}` : 'New companion'}
        </Text>
      </div>
      <Field label="Name">
        <TextInput
          value={f.name}
          label="Name"
          placeholder="QA"
          onChange={(name) => {
            set(ownHandle ? { name } : { name, handle: deriveHandle(name) });
          }}
        />
      </Field>
      <Field label="Handle">
        <TextInput
          value={f.handle}
          label="Handle"
          placeholder="qa"
          onChange={(handle) => {
            setOwnHandle(true);
            set({ handle: handle.replace(/^@/, '').toLowerCase() });
          }}
        />
        {f.handle && problem ? (
          <output {...stylex.props(styles.bad)}>{problem}</output>
        ) : (
          <p {...stylex.props(styles.help)}>{f.handle ? `Mention it as @${f.handle}.` : 'How you @mention it.'}</p>
        )}
      </Field>
      <Field label="Role">
        <TextInput
          value={f.role}
          label="Role"
          placeholder="Tests changes and finds what breaks"
          onChange={(role) => {
            set({ role: role.slice(0, 120) });
          }}
        />
      </Field>
      <Field label="Prompt">
        <p {...stylex.props(styles.help)}>
          What it is, how it works and what it answers with. It reads the issue and the thread.
        </p>
        <TextArea
          value={f.prompt}
          look={styles.prompt}
          label="Prompt"
          placeholder="You are…"
          onChange={(prompt) => {
            set({ prompt: prompt.slice(0, 8000) });
          }}
        />
      </Field>
      {!f.prompt.trim() && (
        <fieldset {...stylex.props(styles.fieldset, styles.row)} aria-label="Start from a template">
          <Note>Start from</Note>
          {TEMPLATES.map((t) => (
            <Button
              key={t.key}
              label={t.key}
              small
              onClick={() => {
                const name = f.name.trim() || t.name;
                set({
                  prompt: t.prompt,
                  role: f.role.trim() || t.role,
                  name,
                  ...(ownHandle ? {} : { handle: deriveHandle(name) }),
                });
              }}
            />
          ))}
        </fieldset>
      )}
      <Group label="Model">
        <Segments
          label="Model"
          value={f.model}
          options={[
            { value: 'default', label: 'Default' },
            { value: 'fast', label: 'Fast' },
          ]}
          onChange={(model) => {
            set({ model });
          }}
        />
      </Group>
      <Group label="MCP tools">
        <p {...stylex.props(styles.help)}>The Docket tools its chat may call. A tool left unticked is refused.</p>
        <ToolChecklist
          groups={groups}
          tools={f.tools}
          onToggle={(t) => {
            set({ tools: toggled(groups, f.tools, t) });
          }}
        />
      </Group>
      {connectors.length > 0 && (
        <Group label="Connectors">
          <p {...stylex.props(styles.help)}>Named in its prompt as ones it may use; not enforced yet.</p>
          <fieldset {...stylex.props(styles.fieldset, styles.tools)} aria-label="Connectors">
            {connectors.map((c) => (
              <div key={c.name} {...stylex.props(styles.tool)}>
                <Check
                  on={f.connectors.includes(c.name)}
                  label={c.name}
                  onToggle={() => {
                    set({
                      connectors: f.connectors.includes(c.name)
                        ? f.connectors.filter((x) => x !== c.name)
                        : [...f.connectors, c.name],
                    });
                  }}
                >
                  <span {...stylex.props(styles.toolText)}>
                    <span>{capitalize(c.name)}</span>
                    <span {...stylex.props(styles.help)}>{c.what}</span>
                  </span>
                </Check>
              </div>
            ))}
          </fieldset>
        </Group>
      )}
      <Group label="Colour">
        <Palette
          value={f.color}
          label="Colour"
          onChange={(color) => {
            set({ color });
          }}
        />
      </Group>
      {error && (
        <Callout tone="bad" icon="alert">
          {error}
        </Callout>
      )}
      <div {...stylex.props(styles.row)}>
        <Button
          label={persona ? 'Save' : 'Add companion'}
          variant="primary"
          disabled={!f.name.trim() || !!problem}
          onClick={save}
        />
        <Button label="Cancel" variant="quiet" onClick={onDone} />
        {onDelete && <Button label="Delete" icon="trash" variant="danger" onClick={onDelete} />}
      </div>
    </div>
  );
}

/** A named group of controls that aren't text fields (a Field would label only the first of them). */
const Group = ({ label, children }: { label: string; children: ReactNode }) => (
  <div {...stylex.props(styles.group)}>
    <span>{label}</span>
    {children}
  </div>
);
