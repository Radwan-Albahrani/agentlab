import * as stylex from '@stylexjs/stylex';
import {
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import type { DocketBoard } from '../../api/types';
import { insertMention, matchMentions, mentionables, mentionQuery } from '../../lib/docket';
import { code, continueList, indent, isUrl, link, mentionAt, toggleList, toggleQuote, wrap, type Edit } from '../../lib/editing';
import { colors, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { TextArea } from '../../ui/inputs';
import { Markdown } from '../../ui/Markdown';
import { caretPoint, Suggest } from '../../ui/Suggest';
import { Face } from './pickers';

const styles = stylex.create({
  box: {
    position: 'relative',
    display: 'grid',
    minWidth: 0,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: colors.line, ':focus-within': colors.accent },
    backgroundColor: colors.panel,
    transitionProperty: 'border-color',
    transitionDuration: '120ms',
  },
  bare: { borderWidth: 0, backgroundColor: 'transparent' },
  area: {
    display: 'block',
    width: '100%',
    minWidth: 0,
    paddingBlock: space.md,
    paddingInline: space.lg,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: 'inherit',
    // 16 px on a phone, so iOS doesn't zoom into the field
    fontSize: text.body,
    lineHeight: 1.5,
    resize: 'none',
    fieldSizing: 'content',
    outline: 'none',
    tabSize: 2,
    '::placeholder': { color: colors.faint },
  },
  short: { minHeight: { default: 64, [media.coarse]: 72 }, maxHeight: 320 },
  doc: { minHeight: 140, maxHeight: '60vh' },
  // in a sheet that scrolls: as tall as what is written
  sheet: { minHeight: 96, paddingInline: 0, paddingBlock: space.xs },
  // a phone's composer over the keyboard: one line that grows a little
  line: { minHeight: 40, maxHeight: 140, paddingBlock: space.sm },
  preview: { paddingBlock: space.md, paddingInline: space.lg, minHeight: 64, fontSize: text.body, overflowWrap: 'anywhere' },
  empty: { color: colors.faint },
  foot: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.sm,
    paddingInline: space.sm,
    paddingBlockEnd: space.sm,
    minWidth: 0,
  },
  hint: { flexGrow: 1, minWidth: 0, fontSize: text.xs, color: colors.faint },
});

type Size = 'short' | 'doc' | 'sheet' | 'line';

export type Format = 'mention' | 'bullet' | 'task' | 'code' | 'quote' | 'link';
export interface EditorHandle {
  format: (kind: Format) => void;
  focus: () => void;
}

/** The formatting keys of a FormatBar over an Editor (its `handle.format`). */
export const FORMAT_KEYS: readonly { value: Format; label: string; icon: string }[] = [
  { value: 'mention', label: 'Mention', icon: 'at' },
  { value: 'bullet', label: 'Bulleted list', icon: 'list' },
  { value: 'task', label: 'Checklist', icon: 'multiple' },
  { value: 'code', label: 'Code', icon: 'code' },
  { value: 'quote', label: 'Quote', icon: 'quote' },
  { value: 'link', label: 'Link', icon: 'link' },
];

/** Markdown written in a plain text area, Linear's way: Cmd+B bold, Cmd+I italic, Cmd+K a link, Cmd+Shift+7 or 8 a
 * numbered or bulleted list, Tab moves a list item in, Enter goes on with the list, a URL pasted over words links
 * them, and @ suggests the people, the companions and the agent. Cmd+Enter `onSubmit`s, Escape `onCancel`s; Preview
 * shows it rendered. `actions` sit at its foot (a Send button). */
export function Editor({
  d,
  value,
  onChange,
  label,
  placeholder,
  hint,
  size = 'short',
  bare,
  focusOnMount,
  onSubmit,
  onCancel,
  onBlur,
  actions,
  handle,
  plain,
}: {
  handle?: Ref<EditorHandle>; // for keys outside it (a FormatBar)
  plain?: boolean; // no foot: its keys are a FormatBar's
  d: Pick<DocketBoard, 'members' | 'companions' | 'me'>;
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
  hint?: string;
  size?: Size;
  bare?: boolean; // no frame of its own (inside a dialog that frames it)
  focusOnMount?: boolean; // opened by a person to write in it (an edit, a reply), the caret at the end
  onSubmit?: () => unknown;
  onCancel?: () => unknown;
  onBlur?: () => unknown;
  actions?: ReactNode;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const [preview, setPreview] = useState(false);
  const [mention, setMention] = useState<{
    start: number;
    query: string;
    at: { top: number; left: number; above: boolean };
  } | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const pending = useRef<[number, number] | null>(null);
  const people = useMemo(() => mentionables(d), [d]);
  const found = useMemo(() => (mention ? matchMentions(people, mention.query) : []), [people, mention]);
  const highlighted = found.find((m) => `${m.kind}:${m.id}` === active) ?? found[0];

  const [focusing] = useState(focusOnMount);
  useEffect(() => {
    const el = area.current;
    if (!focusing || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [focusing]);

  // a change made here puts the caret where it belongs once React has written the text
  useLayoutEffect(() => {
    const el = area.current;
    if (el && pending.current) {
      el.setSelectionRange(...pending.current);
      pending.current = null;
    }
  }, [value]);

  const look = (el: HTMLTextAreaElement, text = el.value) => {
    const caret = el.selectionStart;
    const q = el.selectionEnd === caret ? mentionQuery(text, caret) : null;
    if (!q) {
      setMention(null);
      return;
    }
    if (mention?.start === q.start) setMention({ ...mention, query: q.query });
    else {
      const at = caretPoint(el, q.start);
      setMention({ ...q, at: { ...at, top: at.top + el.offsetTop, left: at.left + el.offsetLeft } });
      setActive(null);
    }
  };
  const apply = (e: Edit) => {
    pending.current = [e.start, e.end];
    onChange(e.value);
  };
  const format = (kind: Format) => {
    const el = area.current;
    if (!el) return;
    el.focus();
    const [s, t] = [el.selectionStart, el.selectionEnd];
    if (kind === 'mention') {
      apply(mentionAt(el.value, s, t));
      // the list opens once the @ is in the text and the caret after it
      requestAnimationFrame(() => {
        look(el);
      });
    } else if (kind === 'code') apply(code(el.value, s, t));
    else if (kind === 'quote') apply(toggleQuote(el.value, s, t));
    else if (kind === 'link') apply(link(el.value, s, t));
    else {
      const e = toggleList(el.value, s, t, kind);
      apply({ ...e, start: e.end });
    }
  };
  useImperativeHandle(handle, () => ({
    format,
    focus: () => {
      area.current?.focus();
    },
  }));
  const pick = (key: string | undefined) => {
    const m = found.find((x) => `${x.kind}:${x.id}` === key);
    const el = area.current;
    if (!m || !mention || !el) return;
    const next = insertMention(value, mention.start, el.selectionStart, m.handle);
    setMention(null);
    apply({ value: next.text, start: next.caret, end: next.caret });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const [s, t] = [el.selectionStart, el.selectionEnd];
    const mod = e.metaKey || e.ctrlKey;
    if (mention && found.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const at = highlighted ? found.indexOf(highlighted) : -1;
        const next = found[(at + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % found.length];
        setActive(next ? `${next.kind}:${next.id}` : null);
        return;
      }
      if ((e.key === 'Enter' && !mod) || e.key === 'Tab') {
        e.preventDefault();
        pick(highlighted && `${highlighted.kind}:${highlighted.id}`);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMention(null);
        return;
      }
    }
    if (mod && e.key === 'Enter' && onSubmit) {
      e.preventDefault();
      void onSubmit();
    } else if (e.key === 'Escape' && onCancel) {
      e.preventDefault();
      e.stopPropagation();
      void onCancel();
    } else if (mod && !e.shiftKey && (e.key === 'b' || e.key === 'i')) {
      e.preventDefault();
      apply(wrap(el.value, s, t, e.key === 'b' ? '**' : '_'));
    } else if (mod && !e.shiftKey && e.key === 'k') {
      e.preventDefault();
      apply(link(el.value, s, t));
    } else if (mod && e.shiftKey && (e.code === 'Digit7' || e.code === 'Digit8' || e.code === 'Digit9')) {
      e.preventDefault();
      apply(toggleList(el.value, s, t, e.code === 'Digit8' ? 'bullet' : e.code === 'Digit9' ? 'task' : 'number'));
    } else if (e.key === 'Tab' && !mod) {
      const next = indent(el.value, s, t, e.shiftKey);
      if (next) {
        e.preventDefault();
        apply(next);
      }
    } else if (e.key === 'Enter' && !mod && !e.shiftKey && !e.nativeEvent.isComposing) {
      const next = continueList(el.value, s, t);
      if (next) {
        e.preventDefault();
        apply(next);
      }
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const pasted = e.clipboardData.getData('text/plain');
    if (el.selectionStart !== el.selectionEnd && isUrl(pasted)) {
      e.preventDefault();
      apply(link(el.value, el.selectionStart, el.selectionEnd, pasted.trim()));
    }
  };

  return (
    <div
      {...stylex.props(styles.box, bare && styles.bare)}
      // Preview and the actions are part of it: only leaving the whole editor counts as done
      onBlur={(e) => {
        if (onBlur && !e.currentTarget.contains(e.relatedTarget)) void onBlur();
      }}
    >
      {preview ? (
        <div {...stylex.props(styles.preview, !value.trim() && styles.empty)}>
          {value.trim() ? <Markdown text={value} /> : 'Nothing to preview.'}
        </div>
      ) : (
        <TextArea
          value={value}
          onChange={(v) => {
            onChange(v);
          }}
          label={label}
          placeholder={placeholder}
          look={[styles.area, styles[size]]}
          spellCheck
          areaRef={area}
          onKeyDown={onKeyDown}
          onBlur={() => {
            setMention(null);
          }}
          more={{
            onPaste,
            onInput: (e) => {
              look(e.currentTarget);
            },
            onSelect: (e) => {
              if (mention) look(e.currentTarget);
            },
            role: mention && found.length ? 'combobox' : undefined,
            'aria-expanded': mention && found.length ? true : undefined,
            'aria-controls': mention && found.length ? listId : undefined,
            'aria-autocomplete': mention && found.length ? 'list' : undefined,
            'aria-activedescendant': mention && highlighted ? `${listId}-${highlighted.kind}:${highlighted.id}` : undefined,
          }}
        />
      )}
      {mention && found.length > 0 && !preview && (
        <Suggest
          id={listId}
          label="Mention"
          at={mention.at}
          active={highlighted ? `${highlighted.kind}:${highlighted.id}` : null}
          items={found.map((m) => ({
            value: `${m.kind}:${m.id}`,
            label: m.name,
            hint: `@${m.handle}`,
            icon: <Face kind={m.kind} name={m.name.replace(/ \((you|your agent)\)$/, '')} size={16} />,
          }))}
          onActive={setActive}
          onPick={pick}
        />
      )}
      {!plain && (
        <div {...stylex.props(styles.foot)}>
          <span {...stylex.props(styles.hint)}>{hint}</span>
          {!preview && (
            <Button
              label="Checklist"
              icon="multiple"
              iconOnly
              variant="quiet"
              small
              hint="Checklist (⌘⇧9)"
              onClick={() => {
                const el = area.current;
                if (!el) return;
                apply(toggleList(el.value, el.selectionStart, el.selectionEnd, 'task'));
                el.focus();
              }}
            />
          )}
          <Button
            label={preview ? 'Write' : 'Preview'}
            icon={preview ? 'edit' : 'eye'}
            iconOnly
            variant="quiet"
            small
            onClick={() => {
              setPreview((v) => !v);
            }}
          />
          {actions}
        </div>
      )}
    </div>
  );
}
