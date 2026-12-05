import * as stylex from '@stylexjs/stylex';
import { colors, font, media, radius, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { forwardRef, type ComponentProps } from 'react';

// Text entry. 17px on a phone always: iOS zooms into anything smaller.

const styles = stylex.create({
  base: {
    width: '100%',
    boxSizing: 'border-box',
    margin: 0,
    borderWidth: 0,
    color: colors.fg,
    fontFamily: font.sans,
    outline: 'none',
    '::placeholder': { color: colors.faint },
  },
  // a sheet's title line: big, borderless, growing as it wraps
  title: {
    padding: 0,
    resize: 'none',
    backgroundColor: 'transparent',
    fontSize: { default: '22px', [media.desktop]: '20px' },
    fontWeight: 600,
    lineHeight: 1.3,
    fieldSizing: 'content',
    minHeight: '1.3em',
  },
  // the body under it: plain, quiet until typed in
  body: {
    padding: 0,
    resize: 'none',
    backgroundColor: 'transparent',
    fontSize: { default: '17px', [media.desktop]: type.body },
    lineHeight: 1.45,
    fieldSizing: 'content',
    minHeight: '4.4em',
  },
  // a field in a form or a settings group
  field: {
    minHeight: size.touch,
    paddingInline: space.lg,
    borderRadius: radius.sm,
    backgroundColor: colors.panel,
    fontSize: { default: '17px', [media.desktop]: type.body },
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 2px ${colors.focus}` },
  },
});

export const TitleField = forwardRef<HTMLTextAreaElement, ComponentProps<'textarea'>>(function TitleField(props, ref) {
  return <textarea ref={ref} rows={1} {...props} {...stylex.props(styles.base, styles.title)} />;
});

export const BodyField = forwardRef<HTMLTextAreaElement, ComponentProps<'textarea'>>(function BodyField(props, ref) {
  return <textarea ref={ref} rows={3} {...props} {...stylex.props(styles.base, styles.body)} />;
});

export const TextField = forwardRef<HTMLInputElement, ComponentProps<'input'>>(function TextField(props, ref) {
  return <input ref={ref} {...props} {...stylex.props(styles.base, styles.field)} />;
});
