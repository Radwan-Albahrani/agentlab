import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useChannelsRefresh, useCompanionSecrets } from '../../api/queries';
import type { Channel, Companion, GithubPerson, SettingField, SettingGroup } from '../../api/types';
import { chatApp } from '../../lib/companion';
import { Select } from '../../ui/Select';
import { Disclosure, RadioCards, Switch } from '../../ui/controls';
import { useAct } from '../../api/useAct';
import { Icon } from '../../ui/Icon';
import { TextInput } from '../../ui/inputs';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { LinkList } from '../../ui/chrome';
import { Inline, Stack } from '../../ui/layout';
import { Callout, EmptyCard, Section } from '../../ui/page';
import { Picker } from '../../ui/Picker';
import { Setting, Settings } from '../../ui/Settings';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { ChatAppContext, useChatApp } from './chatApp';
import { Avatar, Pill } from '../../ui/status';
import { CompanionSecrets } from './Upkeep';
import { WhatsAppPeople } from './WhatsAppPeople';
import { whoByChannel } from '../../lib/who';
import { attachLine } from '../../lib/channels';
import { CHANNELS } from '../../app/menu';

const styles = stylex.create({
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

// each settings page: its bar title and its row's icon ("who-<app>" pages are named by their chat app)
const PAGES: Record<string, { title: string; icon: string }> = {
  channels: { title: 'Channels', icon: 'chat' },
  routing: { title: 'Notifications & routing', icon: 'bell' },
  instructions: { title: 'Instructions', icon: 'edit' },
  reviews: { title: 'Pull request reviews', icon: 'pr' },
  posts: { title: 'Where it posts', icon: 'send' },
  advanced: { title: 'Advanced', icon: 'sliders' },
  connection: { title: 'Connection', icon: 'key' },
  diagnostics: { title: 'Diagnostics', icon: 'info' },
};

// the groups whose fields have a page of their own; a companion older than groups puts every setting under Advanced
const FIELD_PAGES: SettingGroup[] = ['reviews', 'posts', 'advanced'];

const savedValues = (d: Companion) => Object.fromEntries((d.settings ?? []).map((f) => [f.key, f.value]));

// a choice, switch or number as `when` names it ('true', 'team')
const asText = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'boolean' || typeof v === 'number' ? String(v) : '');

/** The fields shown for these values: a field's `when` names the values other settings must have. */
const visible = (d: Companion, values: Record<string, unknown>) =>
  (d.settings ?? []).filter((f) => Object.entries(f.when ?? {}).every(([k, ok]) => ok.includes(asText(values[k]))));

const inGroup = (fields: SettingField[], group: SettingGroup) => fields.filter((f) => (f.group ?? 'advanced') === group);

/** "Who can use it", one group per chat app. */
const whoGroups = (d: Companion, values: Record<string, unknown>) =>
  whoByChannel(
    inGroup(visible(d, values), 'who'),
    d.apps.map((a) => a.id),
  );

const summary = (fields: SettingField[], channels: Channel[]) =>
  fields
    .map((f) => summaryOf(f, channels))
    .filter(Boolean)
    .join(' · ');

/** The bar title of a settings page, or null for a page there is not. */
export function settingsTitle(d: Companion, page: string): string | null {
  if (!page.startsWith('who-')) return PAGES[page]?.title ?? null;
  const groups = whoGroups(d, savedValues(d));
  const group = groups.find((g) => `who-${g.app}` === page);
  if (!group) return null;
  return groups.length > 1 ? `${chatApp(group.app).name} access` : `Who can use ${d.display}`;
}

/** The Settings tab: its pages as grouped rows, each with its current value, opening the page. */
export function SettingsList({ d, health }: { d: Companion; health?: string }) {
  const act = useAct();
  const secrets = useCompanionSecrets(d.name).data?.items;
  const channels = d.channels ?? [];
  const values = savedValues(d);
  const shown = visible(d, values);
  const link = (page: string, detail?: string, tile: true | 'warn' = true) => ({
    to: `/agents/${d.profile}/${d.name}/settings/${page}`,
    title: PAGES[page]?.title ?? page,
    detail,
    icon: <Icon name={PAGES[page]?.icon ?? 'sliders'} size={18} />,
    tile,
  });
  const who = whoGroups(d, values).map(({ app, fields }) => {
    const away = notIn(fields, channels);
    return {
      ...link(
        `who-${app}`,
        away ? `Not in ${chatApp(app).channelMark}${away.name}` : summary(fields, channels),
        away ? 'warn' : true,
      ),
      title: chatApp(app).name,
      icon: <Icon name={chatApp(app).icon} size={18} />,
    };
  });
  // the advanced fields' values (paths, retries) say nothing at a glance
  const fieldPages = FIELD_PAGES.filter((g) => inGroup(shown, g).length).map((g) =>
    link(g, g === 'advanced' ? undefined : summary(inGroup(shown, g), channels) || undefined),
  );
  const missing = secrets?.filter((s) => !s.set && s.required).length ?? 0;
  return (
    <Stack gap="xxl">
      {d.listensOn && (
        <Section title="Listens on" named>
          <LinkList
            label="Listens on"
            rows={
              d.listensOn.length
                ? d.listensOn.map((c) => ({
                    to: `${CHANNELS}/${c.id}`,
                    title: c.label,
                    detail: attachLine(c) || undefined,
                    icon: <Icon name={c.app} size={18} />,
                    tile: true,
                  }))
                : [{ to: CHANNELS, title: 'Attach it on a channel', icon: <Icon name="plus" size={18} />, tile: true }]
            }
          />
        </Section>
      )}
      {/* a companion on the person's channels has no apps of its own to connect */}
      {!d.listensOn && (
        <Section title="Chat apps" named>
          <LinkList
            label="Chat apps"
            rows={[
              link(
                'channels',
                d.apps.length ? d.apps.map((a) => a.name).join(', ') : 'Where people reach it',
                d.apps.some((a) => a.state === 'down') ? 'warn' : true,
              ),
            ]}
          />
        </Section>
      )}
      {d.settings?.length ? (
        who.length > 0 && (
          <Section title={`Who can use ${d.display}`} named>
            <LinkList label={`Who can use ${d.display}`} rows={who} />
          </Section>
        )
      ) : (
        <EmptyCard title="No settings published" text={`${d.display} shares its settings when it starts.`} icon="bot" />
      )}
      {d.settings && (
        <LinkList
          label="Notifications and instructions"
          rows={[link('routing', 'Where notices go, and rules'), link('instructions', 'What it always keeps in mind')]}
        />
      )}
      {fieldPages.length > 0 && <LinkList label="More settings" rows={fieldPages} />}
      <LinkList
        label="Connection and diagnostics"
        rows={[
          link(
            'connection',
            !secrets ? 'Its tokens and keys' : missing ? `${missing} to set` : 'All set',
            missing ? 'warn' : true,
          ),
          link('diagnostics', health),
        ]}
      />
      <LinkList
        label={`Remove ${d.display}`}
        rows={[
          {
            to: `/agents/${d.profile}/${d.name}/settings`,
            id: 'remove',
            onPress: () => {
              void act(
                `/api/companions/${d.name}/remove`,
                {},
                {
                  confirm: {
                    text: `Remove ${d.display}? The bot stops and its data (tasks, settings, secrets) is archived. Its code stays in the agent's workspace, so it can be set up again.`,
                    action: 'Remove',
                    danger: true,
                  },
                },
              );
            },
            title: `Remove ${d.display}`,
            icon: <Icon name="trash" size={18} />,
            tile: 'bad',
          },
        ]}
      />
    </Stack>
  );
}

/** A settings page of fields (who-<app>, reviews, posts, advanced) or Connection; null for a page it doesn't draw. */
export function SettingsPage({ d, page }: { d: Companion; page: string }) {
  if (page === 'connection') return <CompanionSecrets name={d.name} display={d.display} />;
  const app = page.startsWith('who-') ? whoGroups(d, savedValues(d)).find((g) => `who-${g.app}` === page)?.app : undefined;
  if (!app && !FIELD_PAGES.includes(page as SettingGroup)) return null;
  // its own draft per page: leaving a page drops what it did not save
  return <FieldPage key={page} d={d} page={page} />;
}

/** A page's fields as a draft: nothing reaches the companion until Save. */
function FieldPage({ d, page }: { d: Companion; page: string }) {
  const act = useAct();
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const values = { ...savedValues(d), ...draft };
  const channels = d.channels ?? [];
  const group = page.startsWith('who-') ? whoGroups(d, values).find((g) => `who-${g.app}` === page) : undefined;
  const fields = group?.fields ?? inGroup(visible(d, values), page as SettingGroup);
  // WhatsApp's people change one at a time, on their own (the owner also changes them from their phone)
  const byNumber = (f: SettingField) => !!group?.byNumber && f.type === 'people';
  const valueOf = (f: SettingField) => (f.key in draft ? draft[f.key] : f.value);
  const changed = fields.filter((f) => !byNumber(f) && f.key in draft && !same(draft[f.key], f.value));
  const away = notIn(
    fields.map((f) => ({ ...f, value: valueOf(f) })),
    channels,
  );
  const edit = (key: string, v: unknown) => {
    setDraft((was) => ({ ...was, [key]: v }));
    setSaved(false);
  };
  const save = async () => {
    setBusy(true);
    const url = `/api/companions/${d.name}/settings`;
    const done: string[] = [];
    for (const f of changed) {
      const now = draft[f.key];
      let ok = true;
      if (f.type === 'people') {
        // one person at a time: the bot changes them too (WhatsApp's /allow), so a whole list could undo its change
        const was = list(f.value);
        const is = list(now);
        for (const person of [...is.filter((p) => !was.includes(p)), ...was.filter((p) => !is.includes(p))])
          ok = (await act(url, { key: f.key, person, on: is.includes(person) }, { quiet: true })) && ok;
      } else ok = await act(url, { key: f.key, value: now }, { quiet: true });
      if (ok) done.push(f.key);
    }
    setDraft((was) => Object.fromEntries(Object.entries(was).filter(([k]) => !done.includes(k))));
    setSaved(done.length === changed.length);
    setBusy(false);
  };
  return (
    <ChatAppContext.Provider value={group?.app ?? d.app}>
      <Stack gap="lg">
        {away && (
          <Callout tone="warn" icon="alert">
            {d.display} is not in {chatApp(group?.app ?? d.app).channelMark}
            {away.name} yet: invite it there.
          </Callout>
        )}
        <Card>
          <Settings>
            {fields.map((f) =>
              byNumber(f) ? (
                <Setting key={f.key} label="People who can call it in your chat with them">
                  <WhatsAppPeople name={d.name} field={f} />
                </Setting>
              ) : (
                <Setting key={f.key} label={f.label} help={f.help || undefined}>
                  <Control
                    name={d.name}
                    field={{ ...f, value: valueOf(f) }}
                    onChange={(v) => {
                      edit(f.key, v);
                    }}
                    authors={authorsOf(d)}
                    github={d.pulls?.github.people ?? []}
                    repos={d.pulls?.github.repos ?? []}
                    channels={channels}
                  />
                </Setting>
              ),
            )}
          </Settings>
        </Card>
        {fields.some((f) => !byNumber(f)) && (
          <Inline end>
            {saved && !changed.length && (
              <Pill tone="ok" dot>
                Saved
              </Pill>
            )}
            <Button
              label="Cancel"
              variant="quiet"
              disabled={!changed.length || busy}
              onClick={() => {
                setDraft({});
              }}
            />
            <Button label="Save" variant="primary" busy={busy} disabled={!changed.length} onClick={save} />
          </Inline>
        )}
      </Stack>
    </ChatAppContext.Provider>
  );
}

const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The channel a setting names that the companion is not in yet: the owner has to invite it there. */
const notIn = (fields: SettingField[], channels: Channel[]) =>
  fields
    .filter((f) => f.source === 'channels' && typeof f.value === 'string' && f.value)
    .flatMap((f) => channels.filter((c) => c.id === f.value && !c.member))[0];

/** Who opened the pull requests the companion sees, most pull requests first. */
function authorsOf(d: Companion): Author[] {
  const by = new Map<string, Author>();
  for (const p of d.pulls?.items ?? []) {
    const a = by.get(p.author) ?? { login: p.author, avatar: p.avatar, prs: 0 };
    a.prs += 1;
    by.set(p.author, a);
  }
  return [...by.values()].filter((a) => a.login !== d.pulls?.me).toSorted((a, b) => b.prs - a.prs);
}

/** A setting's current value in a few words, for its row ('' when there is nothing to say, or only a path). */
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
  if (!s || /^[~/]/.test(s)) return '';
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
  onChange: (v: unknown) => void;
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
  if (f.type === 'bool')
    return (
      <Switch
        on={!!f.value}
        label={f.label}
        onToggle={() => {
          onChange(!f.value);
        }}
      />
    );
  if (f.type === 'people') return <People field={f} onChange={onChange} />;
  if (f.type === 'links') return <Links field={f} onChange={onChange} authors={authors} github={github} />;
  return <TextInput value={typeof f.value === 'string' ? f.value : ''} onChange={onChange} label={f.label} />;
}

function People({ field: f, onChange }: { field: SettingField; onChange: (v: unknown) => void }) {
  const app = useChatApp();
  const [round, setRound] = useState(0); // remounts the picker so it clears after each add
  const picked = list(f.value);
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
            onChange([...picked, id]);
          }}
        />
      </div>
      {picked.length === 0 ? (
        <span {...stylex.props(styles.none)}>
          <Icon name="key" size={15} />
          Only you can tag it.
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
                    onChange(picked.filter((p) => p !== id));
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
  onChange: (v: unknown) => void;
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
    onChange(slack ? [...rest, { github, slack }] : rest);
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
