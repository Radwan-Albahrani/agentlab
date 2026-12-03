import { code, continueList, indent, link, mentionAt, taskIndexAt, toggleList, toggleQuote, toggleTask, wrap } from './editing';

// a caret written as | in the text
const at = (s: string) => ({ value: s.replace('|', ''), start: s.indexOf('|'), end: s.indexOf('|') });
const shown = (e: { value: string; start: number; end: number } | null) =>
  e && (e.start === e.end ? e.value.slice(0, e.start) + '|' + e.value.slice(e.start) : e.value);

describe('editing', () => {
  it('goes on with a list on Enter: bullets, numbers, tasks; an empty item ends it', () => {
    const enter = (s: string) => {
      const c = at(s);
      return shown(continueList(c.value, c.start, c.end));
    };
    expect(enter('- one|')).toBe('- one\n- |');
    expect(enter('  * nested|')).toBe('  * nested\n  * |');
    expect(enter('9. nine|')).toBe('9. nine\n10. |');
    expect(enter('- [x] done|')).toBe('- [x] done\n- [ ] |');
    expect(enter('- one\n- |')).toBe('- one\n\n|');
    expect(enter('plain|')).toBeNull();
  });

  it('wraps the selection in a mark, or takes it off', () => {
    expect(wrap('make it bold', 8, 12, '**')).toEqual({ value: 'make it **bold**', start: 10, end: 14 });
    expect(wrap('make it **bold**', 10, 14, '**')).toEqual({ value: 'make it bold', start: 8, end: 12 });
    expect(shown(wrap('ab', 1, 1, '_'))).toBe('a_|_b');
  });

  it('makes a link of the selection, with the url typed next or pasted', () => {
    expect(link('see docs', 4, 8)).toEqual({ value: 'see [docs](url)', start: 11, end: 14 });
    expect(shown(link('see docs', 4, 8, 'https://x.dev'))).toBe('see [docs](https://x.dev)|');
  });

  it('turns lines into a list and back, and moves a list item in and out', () => {
    expect(toggleList('a\nb', 0, 3, 'bullet').value).toBe('- a\n- b');
    expect(toggleList('- a\n- b', 0, 7, 'bullet').value).toBe('a\nb');
    expect(toggleList('a\n- b', 0, 5, 'number').value).toBe('1. a\n2. b');
    expect(toggleList('a\n- b', 0, 5, 'task').value).toBe('- [ ] a\n- [ ] b');
    expect(toggleList('- [ ] a\n- [x] b', 0, 15, 'task').value).toBe('a\nb');
    expect(toggleList('- [ ] a', 0, 7, 'bullet').value).toBe('- a');
    expect(indent('- a', 3, 3, false)).toEqual({ value: '  - a', start: 5, end: 5 });
    expect(indent('  - a', 5, 5, true)).toEqual({ value: '- a', start: 3, end: 3 });
    expect(indent('plain', 2, 2, false)).toBeNull();
  });

  it('quotes lines and back, code spans and blocks, and starts a mention at the caret', () => {
    expect(shown(toggleQuote('a\nb', 0, 3))).toBe('> a\n> b|');
    expect(toggleQuote('> a\n> b', 0, 7).value).toBe('a\nb');
    expect(shown(code('ab', 1, 1))).toBe('a`|`b');
    expect(code('run it', 4, 6).value).toBe('run `it`');
    expect(code('a\nb', 0, 3)).toEqual({ value: '```\na\nb\n```', start: 4, end: 7 });
    expect(shown(mentionAt('hi', 2, 2))).toBe('hi @|');
    expect(shown(mentionAt('hi ', 3, 3))).toBe('hi @|');
    expect(shown(mentionAt('', 0, 0))).toBe('@|');
  });

  it('ticks the nth task box, found from where its line starts', () => {
    const body = 'Steps:\n- [ ] one\n- [x] two\n  - [ ] nested';
    expect(toggleTask(body, 0)).toBe('Steps:\n- [x] one\n- [x] two\n  - [ ] nested');
    expect(toggleTask(body, 1)).toBe('Steps:\n- [ ] one\n- [ ] two\n  - [ ] nested');
    expect(taskIndexAt(body, body.indexOf('- [ ] one'))).toBe(0);
    expect(taskIndexAt(body, body.indexOf('- [x] two'))).toBe(1);
    expect(taskIndexAt(body, body.indexOf('- [ ] nested'))).toBe(2);
  });
});
