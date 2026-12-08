// A table of the moves between a record's states as an XState machine: a record's state changes only as
// `rec.state = M.to(rec.state, next)`, and to() refuses any move the machine doesn't have with IllegalStateError, a
// bug, never something to work around. The companion's records and the adapters' own (a call's status, a guest reply)
// use it.
import { createMachine, type AnyStateMachine } from 'xstate';

export class IllegalStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IllegalStateError';
  }
}

export class Machine<S extends string> {
  readonly name: string;
  readonly moves: ReadonlyMap<S, ReadonlySet<S>>;
  private readonly machine: AnyStateMachine;

  constructor(name: string, moves: Readonly<Record<S, readonly S[]>>) {
    this.name = name;
    const table = new Map<S, ReadonlySet<S>>();
    for (const [from, to] of Object.entries(moves) as [S, readonly S[]][]) table.set(from, new Set(to));
    for (const to of table.values()) {
      const unknown = [...to].filter((s) => !table.has(s));
      if (unknown.length)
        throw new IllegalStateError(`${name}: a move to an unknown state ${unknown.sort().join(', ')}`);
    }
    this.moves = table;
    const states: Record<string, { on: Record<string, string> }> = {};
    for (const [from, to] of table) {
      states[from] = { on: Object.fromEntries([...to].map((t) => [`to.${t}`, t])) };
    }
    const first = [...table.keys()][0];
    this.machine = createMachine({ id: name, initial: first, states });
  }

  // A stored state, checked: anything the machine doesn't name raises.
  of(state: string | null | undefined): S {
    if (state === null || state === undefined || !this.moves.has(state as S)) {
      throw new IllegalStateError(`${this.name} in no known state: ${JSON.stringify(state ?? null)}`);
    }
    return state as S;
  }

  is(state: string | null | undefined, ...states: S[]): boolean {
    return states.includes(this.of(state));
  }

  // The state a new record starts in (or an old record is read as).
  first(state: S): S {
    return this.of(state);
  }

  can(state: string | null | undefined, to: S): boolean {
    const snapshot = this.machine.resolveState({ value: this.of(state), context: undefined });
    return snapshot.can({ type: `to.${to}` });
  }

  // `next`, when the machine allows the move from `state` to it.
  to(state: string | null | undefined, next: S): S {
    const old = this.of(state);
    if (!this.can(old, next)) throw new IllegalStateError(`${this.name}: ${old} -> ${next}`);
    return next;
  }
}
