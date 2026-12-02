import * as stylex from '@stylexjs/stylex';
import { type ReactNode, useContext, useState } from 'react';
import { useChannelsRefresh } from '../../api/queries';
import { useFeedback } from '../../lib/feedback';
import { useRawHash } from '../../lib/useHashTab';
import type { Channel, ChatAppId, GithubPerson, SettingField, SettingGroup } from '../../api/types';
import { chatApp } from '../../lib/companion';
import { ActButton } from '../../ui/actions';
import { Select } from '../../ui/Select';
import { Disclosure, RadioCards, Switch } from '../../ui/controls';
import { useAct } from '../../api/useAct';
import { Icon } from '../../ui/Icon';
import { SubmitField, TextInput } from '../../ui/inputs';
import { Button } from '../../ui/Button';
import { Empty, FoldSection } from '../../ui/page';
import { Picker } from '../../ui/Picker';
import { Setting, Settings } from '../../ui/Settings';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { ChatAppContext, useChatApp } from './chatApp';
import { Avatar, Pill } from '../../ui/status';
import { CompanionSecrets } from './Upkeep';
import { WhatsAppPeople } from './WhatsAppPeople';
import { whoByChannel } from '../../lib/who';

const styles = stylex.create({
  groups: { display: 'grid', gap: space.lg, maxWidth: 860, minWidth: 0 },
  lead: { margin: 0, fontSize: text.md, color: colors.muted },
  group: {
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
    minWidth: 0,
    overflow: 'hidden',
  },
  groupHead: {
    display: 'flex',
    alignItems: 'center',
    gap: space.lg,
    paddingBlock: space.xl,
    paddingInline: space.xxl,
    minWidth: 0,
  },
  groupText: { flexGrow: 1, minWidth: 0, display: 'grid', gap: space.xxxs },
  groupTitle: { margin: 0, fontSize: text.body, fontWeight: 600 },
  groupSummary: { fontSize: text.md, color: colors.muted, overflowWrap: 'anywhere' },
  groupBody: {
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    paddingBlock: space.lg,
    paddingInline: space.xl,
  },
  sections: { display: 'grid', gap: space.lg },
  danger: { display: 'flex', justifyContent: 'flex-end' },
  people: { display: 'grid', gap: space.md, minWidth: 0 },
  search: { display: 'flex', minWidth: 0 },
  list: { display: 'flex', flexWrap: 'wrap', gap: space.sm },
  person: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.sm,
    maxWidth: '100%',
    paddingBlock: space.xxs,
    paddingInlineStart: space.xxs,
    paddingInlineEnd: space.xxs,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    backgroundColor: colors.raised,
  },
  name: { minWidth: 0, fontWeight: 500, fontSize: text.md, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // its hit area reaches past the 22px it draws: 24px, or 44px under a finger
  remove: {
    position: 'relative',
    '::after': { content: '""', position: 'absolute', inset: { default: -1, [media.coarse]: -11 } },
    appearance: 'none',
    borderWidth: 0,
    padding: space.xxs,
    borderRadius: radius.xs,
    display: 'flex',
    cursor: 'pointer',
    backgroundColor: { default: 'transparent', ':hover': colors.badSoft },
    color: { default: colors.faint, ':hover': colors.bad },
    transitionProperty: 'background-color, color',
    transitionDuration: '140ms',
    opacity: { default: 1, ':active': 0.85 },
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 2,
  },
  links: { display: 'grid', gap: space.md, minWidth: 0 },
  pairs: { display: 'grid', gap: space.xs },
  pair: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    flexWrap: 'wrap',
    paddingBlock: space.sm,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    minWidth: 0,
  },
  who: { display: 'flex', alignItems: 'center', gap: space.sm, flexGrow: 1, flexShrink: 1, flexBasis: '180px', minWidth: 0 },
  whoText: { display: 'grid', minWidth: 0 },
  sub: { fontSize: text.xs, color: colors.faint },
  ok: { color: colors.ok },
  pick: { display: 'flex', flexGrow: 2, flexShrink: 1, flexBasis: '220px', minWidth: 0 },
  login: { fontFamily: font.mono, fontSize: text.md, overflowWrap: 'anywhere' },
  add: { display: 'flex', gap: space.sm, flexWrap: 'wrap', alignItems: 'center', minWidth: 0 },
  addLogin: { flexGrow: 1, flexShrink: 1, flexBasis: '160px', minWidth: 0 },
  addPerson: { flexGrow: 2, flexShrink: 1, flexBasis: '200px', minWidth: 0, display: 'flex' },
  none: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderRadius: radius.md,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.line2,
    fontSize: text.md,
    color: colors.muted,
  },
});

// Grouped by the question a person comes with; a companion older than groups puts every setting under Advanced.
const GROUPS: { key: SettingGroup; title: string }[] = [
  { key: 'who', title: 'Who can use it' },
  { key: 'reviews', title: 'Pull request reviews' },
  { key: 'posts', title: 'Where it posts' },
  { key: 'advanced', title: 'Advanced' },
];

export function CompanionSettings({
  name,
  display,
  fields,
  authors = [],
  github = [],
  repos = [],
  channels = [],
  apps = [],
}: {
  name: string;
  display: string;
  fields: SettingField[];
  authors?: Author[];
  github?: GithubPerson[];
  repos?: string[];
  channels?: Channel[];
  apps?: ChatAppId[];
}) {
  const act = useAct();
  const pageApp = useContext(ChatAppContext);
  const set = (key: string, value: unknown) => act(`/api/companions/${name}/settings`, { key, value });
  // people one at a time: each app's section shows its own, and the bot changes them too (WhatsApp's /allow)
  const setPerson = (f: SettingField, v: unknown) => {
    const was = Array.isArray(f.value) ? (f.value as string[]) : [];
    const now = Array.isArray(v) ? (v as string[]) : [];
    const person = now.find((p) => !was.includes(p)) ?? was.find((p) => !now.includes(p));
    return person && act(`/api/companions/${name}/settings`, { key: f.key, person, on: now.includes(person) });
  };
  const [open, setOpen] = useState<string | null>(useRawHash() === 'secrets' ? 'connection' : null);
  const values = Object.fromEntries(fields.map((f) => [f.key, String(f.value)]));
  const shown = fields.filter((f) => Object.entries(f.when ?? {}).every(([k, ok]) => ok.includes(values[k] ?? '')));
  const groups = GROUPS.map((g) => ({
    ...g,
    title: g.key === 'who' ? `Who can use ${display}` : g.title,
    fields: shown.filter((f) => (f.group ?? 'advanced') === g.key),
  })).filter((g) => g.fields.length);
  const toggle = (key: string) => {
    setOpen((o) => (o === key ? null : key));
  };
  const summary = (fs: SettingField[]) =>
    fs
      .map((f) => summaryOf(f, channels))
      .filter(Boolean)
      .join(' · ');
  const settings = (fs: SettingField[], byNumber = false) => (
    <Settings>
      {fs.map((f) =>
        byNumber && f.type === 'people' ? (
          <Setting key={f.key} label="People who can call it in your chat with them">
            <WhatsAppPeople name={name} field={f} />
          </Setting>
        ) : (
          <Setting key={f.key} label={f.label} help={f.help || undefined}>
            <Control
              name={name}
              field={f}
              onChange={(v) => (f.type === 'people' ? setPerson(f, v) : set(f.key, v))}
              authors={authors}
              github={github}
              repos={repos}
              channels={channels}
            />
          </Setting>
        ),
      )}
    </Settings>
  );
  return (
    <div {...stylex.props(styles.groups)}>
      <p {...stylex.props(styles.lead)}>
        Changes save as you make them, with no restart. Or just tell the agent in T3, like &quot;let Ali give {display}{' '}
        work&quot;.
      </p>
      {!fields.length && (
        <Empty title="No settings published" text={`${display} shares its settings when it starts.`} icon="bot" />
      )}
      {groups.map((g) => {
        const byApp = g.key === 'who' ? whoByChannel(g.fields, apps) : [];
        // who can use it: one folding section per chat app, shown in place (like Connection's)
        return byApp.length ? (
          <Group key={g.key} title={g.title}>
            <div {...stylex.props(styles.sections)}>
              {byApp.map(({ app, fields: fs, byNumber }) => {
                const away = notIn(fs, channels);
                return (
                  <FoldSection
                    key={app}
                    title={chatApp(app).name}
                    icon={chatApp(app).icon}
                    sub={summary(fs)}
                    defaultOpen={!!away}
                    status={away && <Pill tone="warn">{`Not in ${chatApp(app).channelMark}${away.name}`}</Pill>}
                  >
                    <ChatAppContext.Provider value={app}>{settings(fs, byNumber)}</ChatAppContext.Provider>
                  </FoldSection>
                );
              })}
            </div>
          </Group>
        ) : (
          <Group
            key={g.key}
            title={g.title}
            summary={summary(g.fields)}
            open={open === g.key}
            onToggle={() => {
              toggle(g.key);
            }}
          >
            <ChatAppContext.Provider value={pageApp}>{settings(g.fields)}</ChatAppContext.Provider>
          </Group>
        );
      })}
      <Group
        title="Connection"
        summary="Its tokens and keys: set or missing, never shown"
        open={open === 'connection'}
        onToggle={() => {
          toggle('connection');
        }}
      >
        <CompanionSecrets name={name} display={display} />
      </Group>
      <div {...stylex.props(styles.danger)}>
        <ActButton
          label={`Remove ${display}`}
          icon="trash"
          variant="danger"
          small
          url={`/api/companions/${name}/remove`}
          confirm={{
            text: `Remove ${display}? The bot stops and its data (tasks, settings, secrets) is archived. Its code stays in the agent's workspace, so it can be set up again.`,
            action: 'Remove',
            danger: true,
          }}
        />
      </div>
    </div>
  );
}

/** One group: its title and current values on one line; its settings once opened. Without `onToggle` it is always open. */
function Group({
  title,
  summary,
  open = true,
  onToggle,
  children,
}: {
  title: string;
  summary?: string;
  open?: boolean;
  onToggle?: () => void;
  children: ReactNode;
}) {
  return (
    <section {...stylex.props(styles.group)} aria-label={title}>
      <div {...stylex.props(styles.groupHead)}>
        <div {...stylex.props(styles.groupText)}>
          <h3 {...stylex.props(styles.groupTitle)}>{title}</h3>
          {summary && <span {...stylex.props(styles.groupSummary)}>{summary}</span>}
        </div>
        {/* changes save as they are made: closing saves nothing */}
        {onToggle && <Button label={open ? 'Close' : 'Edit'} small variant={open ? 'quiet' : undefined} onClick={onToggle} />}
      </div>
      {open && <div {...stylex.props(styles.groupBody)}>{children}</div>}
    </section>
  );
}

/** The channel a setting names that the companion is not in yet: the owner has to invite it there. */
const notIn = (fields: SettingField[], channels: Channel[]) =>
  fields
    .filter((f) => f.source === 'channels' && typeof f.value === 'string' && f.value)
    .flatMap((f) => channels.filter((c) => c.id === f.value && !c.member))[0];

/** A setting's current value in a few words, for its group's one line ('' when there is nothing to say). */
export function summaryOf(f: SettingField, channels: Channel[]): string {
  const v = f.value;
  if (f.type === 'choice') {
    const label = f.options?.find((o) => o.value === String(v))?.label ?? String(v);
    return f.key === 'review_slots' ? `${label} at a time` : label;
  }
  if (f.type === 'bool') return v ? f.label : '';
  if (f.type === 'people') {
    const n = Array.isArray(v) ? v.length : 0;
    return n ? `you + ${n} ${n === 1 ? 'person' : 'people'}` : 'only you';
  }
  if (f.type === 'links') {
    const n = Array.isArray(v) ? v.length : 0;
    return n ? `${n} paired` : '';
  }
  const s = typeof v === 'string' ? v : '';
  if (!s) return '';
  if (f.source === 'channels') return `${f.label.replace(/ channel$/i, '')}: #${channels.find((c) => c.id === s)?.name ?? s}`;
  return f.key === 'github_user' ? `you are ${s}` : s;
}

const SEARCH = {
  channels: 'Search channels…',
  github_people: 'Search GitHub people…',
  github_repos: 'Search private repositories…',
};

function Control({
  name,
  field: f,
  onChange,
  authors,
  github,
  repos,
  channels,
}: {
  name: string;
  field: SettingField;
  onChange: (v: unknown) => unknown;
  authors: Author[];
  github: GithubPerson[];
  repos: string[];
  channels: Channel[];
}) {
  const [looking, lookAgain] = useChannelsRefresh(name, channels);
  if (f.type === 'choice' && f.options && f.options.length <= 3 && f.options.some((o) => o.help))
    return (
      <RadioCards
        label={f.label}
        value={String(f.value)}
        options={f.options.map((o) => ({ value: o.value, title: o.label, help: o.help }))}
        onChange={onChange}
      />
    );
  if (f.type === 'choice')
    return <Select label={f.label} value={String(f.value)} options={f.options ?? []} onChange={onChange} />;
  const source =
    f.source === 'channels'
      ? channels.map((c) => ({ value: c.id, label: `#${c.name}` }))
      : f.source === 'github_people'
        ? github.map((g) => ({ value: g.login, label: g.login }))
        : f.source === 'github_repos'
          ? repos.map((r) => ({ value: r, label: r }))
          : null;
  if (f.type === 'text' && source?.length)
    return (
      <Picker
        items={source}
        value={typeof f.value === 'string' ? f.value : ''}
        label={f.label}
        placeholder={SEARCH[f.source ?? 'channels']}
        empty={looking ? 'Looking for new channels…' : 'Nothing matches'}
        onMiss={f.source === 'channels' ? lookAgain : undefined}
        onChange={onChange}
      />
    );
  if (f.type === 'bool') return <Switch on={!!f.value} label={f.label} onToggle={() => onChange(!f.value)} />;
  if (f.type === 'people') return <People field={f} onChange={onChange} />;
  if (f.type === 'links') return <Links field={f} onChange={onChange} authors={authors} github={github} />;
  return (
    <SubmitField initial={typeof f.value === 'string' ? f.value : ''} button="Save" keep primary={false} onSubmit={onChange} />
  );
}

function People({ field: f, onChange }: { field: SettingField; onChange: (v: unknown) => unknown }) {
  const app = useChatApp();
  const { confirm } = useFeedback();
  const [round, setRound] = useState(0); // remounts the picker so it clears after each add
  const picked = Array.isArray(f.value) ? (f.value as string[]) : [];
  const options = f.options ?? [];
  const byId = Object.fromEntries(options.map((o) => [o.value, o]));
  const items = options.filter((o) => !picked.includes(o.value)).map((o) => ({ value: o.value, label: o.label }));
  return (
    <div {...stylex.props(styles.people)}>
      <div {...stylex.props(styles.search)}>
        <Picker
          key={round}
          items={items}
          value=""
          label="Add a person"
          placeholder={options.length ? 'Search people to add…' : app.noPeople}
          empty="Nobody else matches"
          onChange={(id) => {
            if (!id) return;
            setRound((r) => r + 1);
            void onChange([...picked, id]);
          }}
        />
      </div>
      {picked.length === 0 ? (
        <span {...stylex.props(styles.none)}>
          <Icon name="key" size={15} />
          Only you can tag it right now.
        </span>
      ) : (
        <div {...stylex.props(styles.list)}>
          {picked.map((id) => {
            const label = byId[id]?.label ?? id;
            return (
              <span key={id} {...stylex.props(styles.person)}>
                <Avatar name={label} src={byId[id]?.avatar} size={24} />
                <span {...stylex.props(styles.name)}>{label}</span>
                <button
                  type="button"
                  aria-label={`Remove ${label}`}
                  title="Remove access"
                  onClick={() => {
                    const text = `Remove ${label}'s access? They can't tag it any more until you add them again.`;
                    void confirm(text, { action: 'Remove', danger: true }).then(
                      (ok) => ok && onChange(picked.filter((p) => p !== id)),
                    );
                  }}
                  {...stylex.props(styles.remove)}
                >
                  <Icon name="x" size={14} />
                </button>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface Link {
  github: string;
  slack: string; // the person's id in the companion's chat app (Slack or Telegram); the key predates Telegram
}

export interface Author {
  login: string;
  avatar: string;
  prs: number;
}

const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The chat app person (Slack or Telegram) whose name best matches a GitHub login, or '' when nothing is close. */
export function guessSlack(login: string, people: { value: string; label: string }[]): string {
  const l = norm(login);
  if (l.length < 3) return '';
  let best = '';
  let bestScore = 0;
  for (const p of people) {
    const name = norm(p.label);
    const first = norm(p.label.split(/\s+/)[0] ?? '');
    const score =
      name === l
        ? 4
        : name.includes(l) || (name.length >= 4 && l.includes(name))
          ? 3
          : first.length >= 4 && l.startsWith(first)
            ? 2
            : 0;
    if (score > bestScore) {
      best = p.value;
      bestScore = score;
    }
  }
  return best;
}

/** GitHub people linked to the chat app: the authors of open pull requests come listed, each with a suggested match. */
function Links({
  field: f,
  onChange,
  authors,
  github,
}: {
  field: SettingField;
  onChange: (v: unknown) => unknown;
  authors: Author[];
  github: GithubPerson[];
}) {
  const app = useChatApp();
  const pairs = Array.isArray(f.value) ? (f.value as Link[]) : [];
  const options = f.options ?? [];
  const byId = Object.fromEntries(options.map((o) => [o.value, o]));
  const linked = new Map(pairs.map((p) => [p.github.toLowerCase(), p.slack]));
  const link = (github: string, slack: string) => {
    const rest = pairs.filter((p) => p.github.toLowerCase() !== github.toLowerCase());
    void onChange(slack ? [...rest, { github, slack }] : rest);
  };
  const known = new Set(authors.map((a) => a.login.toLowerCase()));
  const rows: Author[] = [
    ...authors,
    ...pairs.filter((p) => !known.has(p.github.toLowerCase())).map((p) => ({ login: p.github, avatar: '', prs: 0 })),
  ];
  return (
    <div {...stylex.props(styles.links)}>
      {rows.length === 0 ? (
        <span {...stylex.props(styles.none)}>
          <Icon name="github" size={15} />
          No pull requests yet: their authors show up here to link.
        </span>
      ) : (
        <div {...stylex.props(styles.pairs)}>
          {rows.map((a) => {
            const current = linked.get(a.login.toLowerCase()) ?? '';
            const guess = current ? '' : guessSlack(a.login, options);
            return (
              <div key={a.login} {...stylex.props(styles.pair)}>
                <div {...stylex.props(styles.who)}>
                  <Avatar name={a.login} src={a.avatar} size={24} />
                  <div {...stylex.props(styles.whoText)}>
                    <span {...stylex.props(styles.login)}>{a.login}</span>
                    <span {...stylex.props(styles.sub)}>
                      {current ? (
                        <span {...stylex.props(styles.ok)}>Gets their review results</span>
                      ) : a.prs ? (
                        `${a.prs} open pull request${a.prs === 1 ? '' : 's'}`
                      ) : (
                        'Not linked'
                      )}
                    </span>
                  </div>
                </div>
                <div {...stylex.props(styles.pick)}>
                  <Picker
                    items={options.map((o) => ({ value: o.value, label: o.label }))}
                    value={current}
                    label={`${app.name} person for ${a.login}`}
                    placeholder={options.length ? `Pick their ${app.name} account…` : app.noPeople}
                    empty="Nobody matches"
                    onChange={(slack) => {
                      link(a.login, slack);
                    }}
                  />
                </div>
                {guess && (
                  <Button
                    label={`Link ${byId[guess]?.label ?? 'them'}`}
                    icon="check"
                    small
                    onClick={() => {
                      link(a.login, guess);
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
      <Other
        onLink={link}
        options={options}
        github={github.filter((g) => !linked.has(g.login.toLowerCase()) && !known.has(g.login.toLowerCase()))}
      />
    </div>
  );
}

/** Someone without an open pull request: pick them from the people who can work on the repos (typed only until Leafy lists them). */
function Other({
  onLink,
  options,
  github,
}: {
  onLink: (github: string, slack: string) => void;
  options: { value: string; label: string }[];
  github: GithubPerson[];
}) {
  const app = useChatApp();
  const [login, setLogin] = useState('');
  const [person, setPerson] = useState('');
  const [round, setRound] = useState(0);
  const name = login.trim().replace(/^@/, '');
  const add = () => {
    if (!name || !person) return;
    onLink(name, person);
    setLogin('');
    setPerson('');
    setRound((r) => r + 1);
  };
  return (
    <Disclosure label="Link someone else">
      <div {...stylex.props(styles.add)}>
        <div {...stylex.props(styles.addLogin)}>
          {github.length ? (
            <Picker
              key={`gh-${round}`}
              items={github.map((g) => ({ value: g.login, label: g.login }))}
              value={login}
              label="GitHub person"
              placeholder="Search GitHub people…"
              empty="Nobody matches"
              onChange={setLogin}
            />
          ) : (
            <TextInput value={login} onChange={setLogin} placeholder="GitHub username" onEnter={add} />
          )}
        </div>
        <div {...stylex.props(styles.addPerson)}>
          <Picker
            key={round}
            items={options}
            value={person}
            label={`Their ${app.name} account`}
            placeholder={`Their ${app.name} account…`}
            empty="Nobody matches"
            onChange={setPerson}
          />
        </div>
        <Button label="Link" icon="plus" small onClick={add} disabled={!name || !person} />
      </div>
    </Disclosure>
  );
}
