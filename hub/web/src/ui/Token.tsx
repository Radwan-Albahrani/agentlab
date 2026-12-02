import * as stylex from '@stylexjs/stylex';
import { PopoverTrigger } from '@ui-sdk/react/popover';
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
} from 'liquid-glass-ui-sdk';
import { glass } from 'liquid-glass-ui-sdk/tokens.stylex';
import { useId, useState, type ReactNode, type SubmitEvent } from 'react';
import { colors, media, radius, space, text } from '../theme/tokens.stylex';
import { Button } from './Button';
import { Icon } from './Icon';
import { TextArea, TextInput } from './inputs';

// A sentence built by tapping its words: each token names what is chosen and opens the choices, in a glass menu (a
// list) or a glass card (text to type). One look for every token; a token left at "any" reads quieter.

const styles = stylex.create({
  sentence: { display: 'block', fontSize: text.body, lineHeight: 2.1, color: colors.fg, overflowWrap: 'anywhere' },
  token: {
    appearance: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    marginInline: 1,
    paddingBlock: 1,
    paddingInlineStart: space.xs,
    paddingInlineEnd: space.xxs,
    minHeight: { default: 26, [media.coarse]: 32 },
    verticalAlign: 'baseline',
    borderWidth: 0,
    borderRadius: radius.sm,
    backgroundColor: colors.accentSoft,
    color: colors.accent,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    fontWeight: 600,
    lineHeight: 1.4,
    textAlign: 'start',
    boxShadow: { default: 'none', ':hover': `inset 0 0 0 1px ${colors.accentLine}` },
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 2,
  },
  any: { backgroundColor: colors.idleSoft, color: colors.muted, fontWeight: 500 },
  // read only: the same word, without the chevron or the press
  still: { paddingInlineEnd: space.xs, cursor: 'inherit', boxShadow: 'none' },
  chevron: { display: 'inline-flex', opacity: 0.7 },
  choice: { display: 'grid', gap: 1, paddingBlock: space.xxs },
  about: { fontSize: text.xs, color: glass.muted, lineHeight: 1.3 },
  form: { display: 'grid', gap: space.md },
  done: { display: 'flex', justifyContent: 'flex-end', gap: space.xs },
});

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A sentence of plain words and tokens (a block, so a button can hold one). */
export const Sentence = ({ children }: { children: ReactNode }) => <span {...stylex.props(styles.sentence)}>{children}</span>;

/** A token that can't be changed here (a sentence read on a phone's list). `any`: left at its everything-value. */
export const Token = ({ any, children }: { any?: boolean; children: ReactNode }) => (
  <span {...stylex.props(styles.token, any && styles.any, styles.still)}>{children}</span>
);

const face = (shown: string) => (
  <>
    <span>{shown}</span>
    <span {...stylex.props(styles.chevron)}>
      <Icon name="chevron" size={13} />
    </span>
  </>
);

/** A menu entry's two lines: its label names it, what it means describes it (`id`: for aria-describedby). */
const choice = (label: string, about: string | undefined, id: string) => (
  <span {...stylex.props(styles.choice)}>
    <span>{cap(label)}</span>
    {about && (
      <span id={id} {...stylex.props(styles.about)}>
        {about}
      </span>
    )}
  </span>
);

const named = (label: string, about: string | undefined, id: string) => ({
  'aria-label': cap(label),
  'aria-describedby': about ? id : undefined,
});

interface Choice<V extends string> {
  value: V;
  label: string;
  about?: string;
}

/** One choice: the token reads the chosen label (or `shown`), its menu lists every choice with what it means.
 * `question` heads the menu and names the token ("Who asked: someone else"). */
export function PickToken<V extends string>({
  question,
  value,
  options,
  onChange,
  any,
  shown,
}: {
  question: string;
  value: V;
  options: Choice<V>[];
  onChange: (v: V) => unknown;
  any?: boolean;
  shown?: string;
}) {
  const label = shown ?? options.find((o) => o.value === value)?.label ?? value;
  const id = useId();
  return (
    <Menu>
      <MenuTrigger variant="none" aria-label={`${question}: ${label}`} {...stylex.props(styles.token, any && styles.any)}>
        {face(label)}
      </MenuTrigger>
      <MenuContent align="start">
        <MenuGroup>
          <MenuGroupLabel>{question}</MenuGroupLabel>
          <MenuRadioGroup value={value} onValueChange={(v) => void onChange(v)}>
            {options.map((o, i) => (
              <MenuRadioItem key={o.value} value={o.value} closeOnSelect {...named(o.label, o.about, `${id}-${i}`)}>
                {choice(o.label, o.about, `${id}-${i}`)}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuContent>
    </Menu>
  );
}

/** Any number of choices; none chosen is `none` (its own first entry, which clears the rest). */
export function ManyToken<V extends string>({
  question,
  value,
  options,
  none,
  shown,
  onChange,
}: {
  question: string;
  value: V[];
  options: Choice<V>[];
  none: Choice<string>;
  shown: string;
  onChange: (v: V[]) => unknown;
}) {
  const id = useId();
  return (
    <Menu>
      <MenuTrigger
        variant="none"
        aria-label={`${question}: ${shown}`}
        {...stylex.props(styles.token, !value.length && styles.any)}
      >
        {face(shown)}
      </MenuTrigger>
      <MenuContent align="start">
        <MenuGroup>
          <MenuGroupLabel>{question}</MenuGroupLabel>
          <MenuCheckboxItem
            value={none.value}
            checked={!value.length}
            onCheckedChange={() => void onChange([])}
            closeOnSelect
            {...named(none.label, none.about, `${id}-none`)}
          >
            {choice(none.label, none.about, `${id}-none`)}
          </MenuCheckboxItem>
          <MenuSeparator />
          {options.map((o, i) => (
            <MenuCheckboxItem
              key={o.value}
              value={o.value}
              checked={value.includes(o.value)}
              closeOnSelect={false}
              onCheckedChange={(on) =>
                void onChange(options.map((x) => x.value).filter((x) => (x === o.value ? on : value.includes(x))))
              }
              {...named(o.label, o.about, `${id}-${i}`)}
            >
              {choice(o.label, o.about, `${id}-${i}`)}
            </MenuCheckboxItem>
          ))}
        </MenuGroup>
      </MenuContent>
    </Menu>
  );
}

/** Text to type: the token reads `shown`, a glass card asks for the text. `long`: several lines (Done saves). */
export function TextToken({
  question,
  about,
  value,
  shown,
  placeholder,
  long,
  onChange,
}: {
  question: string;
  about: string;
  value: string;
  shown: string;
  placeholder: string;
  long?: boolean;
  onChange: (v: string) => unknown;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const done = () => {
    setOpen(false);
    if (draft !== value) void onChange(draft);
  };
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    done();
  };
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        if (o) setDraft(value);
        setOpen(o);
      }}
    >
      <PopoverTrigger aria-label={`${question}: ${shown}`} {...stylex.props(styles.token, !value && styles.any)}>
        {face(shown)}
      </PopoverTrigger>
      <PopoverContent align="start" aria-label={question}>
        <form {...stylex.props(styles.form)} onSubmit={submit}>
          <PopoverTitle>{question}</PopoverTitle>
          <PopoverDescription>{about}</PopoverDescription>
          {long ? (
            <TextArea value={draft} onChange={setDraft} placeholder={placeholder} label={question} prose />
          ) : (
            <TextInput value={draft} onChange={setDraft} placeholder={placeholder} label={question} />
          )}
          <div {...stylex.props(styles.done)}>
            <Button
              label="Cancel"
              variant="quiet"
              small
              onClick={() => {
                setOpen(false);
              }}
            />
            <Button label="Done" variant="primary" small type="submit" />
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
