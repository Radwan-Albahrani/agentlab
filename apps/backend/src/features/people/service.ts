// The cluster's people as Docket knows them: agent owners and admins, each with an @handle (the address's name unless
// taken; their own choice once they set one) and a display name. Docket has no accounts of its own. People who left
// keep their row, so history reads well and nobody else takes their handle.
import { HANDLE } from '@agentlab/core/docket-model';
import { Effect, Context, Layer } from 'effect';
import { Docket } from '../../entry/docket/base.ts';
import { BadHandle, HandleTaken, NotInCluster, type HandleRefused } from './errors.ts';
import { PeopleRepository, type PersonRow } from './repository.ts';
import { baseHandle, freeHandle, nameOf } from './utils/names.ts';

export interface PeopleApi {
  emailsOf(): string[]; // the cluster's people now, by address
  syncPeople(): void; // adds the cluster's new people, each with a free handle
  person(email: string): PersonRow | undefined; // as shown: the name they chose, else Linear's, else the address's
  byHandle(handle: string): PersonRow | undefined; // one of the cluster's people now; someone who left is nobody
  inCluster(email: string): boolean;
  displayName(email: string): string;
  // their own handle and name; a handle is unique and never another's agent's id
  setHandle(email: string, handle: string, name?: string): Effect.Effect<PersonRow, HandleRefused>;
}

export class People extends Context.Service<People, PeopleApi>()('docket/People') {
  static readonly layer = Layer.effect(
    People,
    Effect.gen(function* people() {
      const { cluster } = yield* Docket;
      const repo = yield* PeopleRepository;
      let synced = ''; // the people the table was last brought up to date with
      const emailsOf = () => {
        const c = cluster();
        const all = [...c.agents.map((a) => a.owner), ...c.auth.admins].map((e) => e.trim().toLowerCase());
        return [...new Set(all.filter(Boolean))].sort();
      };
      const syncPeople = () => {
        const emails = emailsOf();
        const stamp = emails.join(',');
        if (synced === stamp) return;
        const known = new Set(repo.emails());
        const taken = new Set(repo.handles());
        for (const email of emails.filter((e) => !known.has(e))) {
          const handle = freeHandle(baseHandle(email), taken);
          taken.add(handle);
          repo.insert({ email, handle, name: nameOf(email), handleSet: false });
        }
        synced = stamp;
      };
      const shown = (row: PersonRow | undefined) => {
        if (!row || row.name !== nameOf(row.email)) return row;
        const linear = repo.linearNames(row.email).find(Boolean);
        return linear ? { ...row, name: linear } : row;
      };
      const holder = (handle: string) => {
        syncPeople();
        return repo.byHandle(handle.toLowerCase());
      };
      const inCluster = (email: string) => emailsOf().includes(email.toLowerCase());
      const person = (email: string) => {
        syncPeople();
        return shown(repo.byEmail(email.toLowerCase()));
      };
      return {
        emailsOf,
        syncPeople,
        person,
        inCluster,
        byHandle: (handle) => {
          const row = holder(handle);
          return row && inCluster(row.email) ? shown(row) : undefined;
        },
        displayName: (email) => person(email)?.name ?? email,
        setHandle: (email, handle, name) =>
          Effect.gen(function* setHandle() {
            syncPeople();
            const me = repo.byEmail(email.toLowerCase()); // as stored, not shown
            if (!me) return yield* new NotInCluster({ message: 'You are not one of this cluster’s people.' });
            const wanted = handle.trim().replace(/^@/, '').toLowerCase();
            if (!HANDLE.test(wanted))
              return yield* new BadHandle({
                message: 'A handle is 2 to 30 letters, digits, - or _, starting with a letter.',
              });
            const other = holder(wanted);
            const agent = cluster().agents.some((a) => a.id === wanted && a.owner !== email);
            if ((other && other.email !== me.email) || agent)
              return yield* new HandleTaken({ message: `@${wanted} is taken.` });
            const display = name === undefined ? me.name : name.trim().replace(/\s+/g, ' ') || me.name;
            const set = { handle: wanted, name: display, handleSet: true };
            repo.update(me.email, set);
            return { ...me, ...set };
          }),
      };
    }),
  ).pipe(Layer.provide(PeopleRepository.layer));
}
