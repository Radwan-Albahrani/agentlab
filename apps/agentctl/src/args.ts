// A small argparse: subcommands, flags, choices, repeatable and optional values, --x/--no-x, and help text.
export interface Opt {
  flag: string; // --name
  kind: 'flag' | 'value' | 'append' | 'toggle' | 'many' | 'maybe';
  help?: string;
  choices?: readonly string[];
  metavar?: string;
  hidden?: boolean;
  short?: string;
}

export interface Pos {
  name: string;
  help?: string;
  choices?: readonly string[];
  nargs?: '?' | '*';
  default?: string;
  metavar?: string;
}

export interface Command {
  help?: string;
  opts?: Opt[];
  pos?: Pos[];
  sub?: Record<string, Command>;
}

export class ParseError extends Error {
  readonly usage: string;

  constructor(message: string, usage: string) {
    super(message);
    this.usage = usage;
  }
}

export class HelpShown extends Error {
  readonly text: string;

  constructor(text: string) {
    super('help');
    this.text = text;
  }
}

type Value = string | boolean | string[] | null;

export class Args {
  cmd = '';
  action = '';
  config = '';
  json = false;
  readonly values = new Map<string, Value>();

  flag(dest: string): boolean {
    return this.values.get(dest) === true;
  }

  value(dest: string): string | null {
    const v = this.values.get(dest);
    return typeof v === 'string' ? v : null;
  }

  list(dest: string): string[] {
    const v = this.values.get(dest);
    return Array.isArray(v) ? v : [];
  }

  toggle(dest: string): boolean | null {
    const v = this.values.get(dest);
    return typeof v === 'boolean' ? v : null;
  }

  has(dest: string): boolean {
    return this.values.get(dest) !== undefined && this.values.get(dest) !== null;
  }
}

export function dest(flag: string): string {
  return flag.replace(/^-+/, '').replaceAll('-', '_');
}

function optUsage(o: Opt): string {
  const meta = o.metavar ?? dest(o.flag).toUpperCase();
  switch (o.kind) {
    case 'flag':
      return `[${o.flag}]`;
    case 'toggle':
      return `[${o.flag} | --no-${o.flag.slice(2)}]`;
    case 'many':
      return `[${o.flag} ${meta} [${meta} ...]]`;
    case 'maybe':
      return `[${o.flag} [${meta}]]`;
    case 'value':
    case 'append':
      return `[${o.flag} ${o.choices ? `{${o.choices.join(',')}}` : meta}]`;
  }
}

function posUsage(p: Pos): string {
  const meta = p.metavar ?? (p.choices ? `{${p.choices.join(',')}}` : p.name);
  if (p.nargs === '?') return `[${meta}]`;
  if (p.nargs === '*') return `[${meta} ...]`;
  return meta;
}

export function usage(prog: string, c: Command): string {
  const parts = [
    `usage: ${prog}`,
    '[-h]',
    ...(c.opts ?? []).filter((o) => !o.hidden).map(optUsage),
    ...(c.pos ?? []).map(posUsage),
  ];
  if (c.sub) parts.push(`{${Object.keys(c.sub).join(',')}} ...`);
  return parts.join(' ');
}

export function help(prog: string, c: Command): string {
  const lines = [usage(prog, c), ''];
  if (c.help) lines.push(c.help, '');
  if (c.sub) {
    lines.push('commands:');
    for (const [name, sub] of Object.entries(c.sub)) lines.push(`  ${name.padEnd(12)} ${sub.help ?? ''}`);
    lines.push('');
  }
  if (c.pos?.length) {
    lines.push('positional arguments:');
    for (const p of c.pos) lines.push(`  ${posUsage(p).padEnd(20)} ${p.help ?? ''}`);
    lines.push('');
  }
  lines.push('options:', '  -h, --help           show this help message and exit');
  for (const o of c.opts ?? []) if (!o.hidden) lines.push(`  ${optUsage(o).slice(1, -1).padEnd(20)} ${o.help ?? ''}`);
  return `${lines.join('\n')}\n`;
}

// Parse argv against `root`; the first two subcommand levels land in args.cmd and args.action.
export function parse(root: Command, argv: string[], prog = 'agentctl'): Args {
  const args = new Args();
  let level = 0;
  let c = root;
  let name = prog;
  let i = 0;
  for (;;) {
    const opts = c.opts ?? [];
    const positional: string[] = [];
    let subName: string | null = null;
    for (const o of opts) {
      const d = dest(o.flag);
      if (!args.values.has(d)) args.values.set(d, o.kind === 'flag' ? false : o.kind === 'append' ? null : null);
    }
    while (i < argv.length) {
      const a = argv[i] ?? '';
      if (a === '-h' || a === '--help') throw new HelpShown(help(name, c));
      if (a.startsWith('-') && a !== '-' && !/^-\d/.test(a)) {
        const [flagText = '', inline] = a.includes('=')
          ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]
          : [a, undefined];
        const negated = flagText.startsWith('--no-')
          ? opts.find((o) => o.kind === 'toggle' && o.flag === `--${flagText.slice(5)}`)
          : undefined;
        const o = negated ?? opts.find((x) => x.flag === flagText || x.short === flagText);
        if (!o) throw new ParseError(`unrecognized arguments: ${a}`, usage(name, c));
        const d = dest(o.flag);
        i++;
        const take = (): string => {
          if (inline !== undefined) return inline;
          const v = argv[i];
          if (v === undefined || (v.startsWith('-') && v !== '-'))
            throw new ParseError(`argument ${o.flag}: expected one argument`, usage(name, c));
          i++;
          return v;
        };
        const check = (v: string): string => {
          if (o.choices && !o.choices.includes(v)) {
            throw new ParseError(
              `argument ${o.flag}: invalid choice: '${v}' (choose from ${o.choices.map((x) => `'${x}'`).join(', ')})`,
              usage(name, c),
            );
          }
          return v;
        };
        switch (o.kind) {
          case 'flag':
            args.values.set(d, true);
            break;
          case 'toggle':
            args.values.set(d, !negated);
            break;
          case 'value':
            args.values.set(d, check(take()));
            break;
          case 'append': {
            const prev = args.values.get(d);
            args.values.set(d, [...(Array.isArray(prev) ? prev : []), check(take())]);
            break;
          }
          case 'many': {
            const got: string[] = [];
            while (i < argv.length && !(argv[i] ?? '').startsWith('-')) got.push(argv[i++] ?? '');
            if (!got.length) throw new ParseError(`argument ${o.flag}: expected at least one argument`, usage(name, c));
            args.values.set(d, got);
            break;
          }
          case 'maybe': {
            const next = argv[i];
            if (inline !== undefined) args.values.set(d, inline);
            else if (next !== undefined && !next.startsWith('-') && !(c.sub && next in c.sub)) {
              args.values.set(d, next);
              i++;
            } else args.values.set(d, '');
            break;
          }
        }
        continue;
      }
      if (c.sub && positional.length === (c.pos ?? []).filter((p) => !p.nargs).length) {
        if (!(a in c.sub)) {
          throw new ParseError(
            `argument ${level === 0 ? 'cmd' : 'action'}: invalid choice: '${a}' (choose from ${Object.keys(c.sub)
              .map((x) => `'${x}'`)
              .join(', ')})`,
            usage(name, c),
          );
        }
        subName = a;
        i++;
        break;
      }
      positional.push(a);
      i++;
    }
    assignPositionals(args, c, positional, usage(name, c));
    if (!c.sub) break;
    if (subName === null) {
      throw new ParseError(`the following arguments are required: ${level === 0 ? 'cmd' : 'action'}`, usage(name, c));
    }
    if (level === 0) args.cmd = subName;
    else if (level === 1) args.action = subName;
    name = `${name} ${subName}`;
    c = c.sub[subName] ?? {};
    level++;
  }
  return args;
}

function assignPositionals(args: Args, c: Command, given: string[], use: string): void {
  const specs = c.pos ?? [];
  const rest = [...given];
  for (const p of specs) {
    if (p.nargs === '*') {
      args.values.set(p.name, rest.splice(0));
      continue;
    }
    const v = rest.shift();
    if (v === undefined) {
      if (p.nargs === '?') {
        args.values.set(p.name, p.default ?? null);
        continue;
      }
      const missing = specs.filter((x) => !x.nargs && !args.values.has(x.name)).map((x) => x.name);
      throw new ParseError(`the following arguments are required: ${missing.join(', ')}`, use);
    }
    if (p.choices && !p.choices.includes(v)) {
      throw new ParseError(
        `argument ${p.name}: invalid choice: '${v}' (choose from ${p.choices.map((x) => `'${x}'`).join(', ')})`,
        use,
      );
    }
    args.values.set(p.name, v);
  }
  if (rest.length) throw new ParseError(`unrecognized arguments: ${rest.join(' ')}`, use);
}
