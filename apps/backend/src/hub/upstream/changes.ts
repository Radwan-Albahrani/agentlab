// What changed upstream, as the hub learns it: one changes-feed subscription per service (Docket now), however many
// tabs are open, fanned out to each tab's /api/events. A tab is told only the names of what changed (never a row) and
// refetches what it shows of them.
import { follow, type FollowOptions } from '@agentlab/platform/changes';
import { Effect, PubSub, type Scope } from 'effect';

// One change: of `topic` and `id` on `upstream`, or (topic '') anything there, after a reset or a drop.
export interface Told {
  upstream: string;
  topic: string;
  id: string;
}

// What a service keeps of its answers while its feed says nothing changed.
export interface Kept {
  changed(live: boolean): void; // drop what is kept; live: the feed is open, so keeping is safe again
}

export class Changes {
  private readonly pubsub = Effect.runSync(PubSub.unbounded<Told>());

  // a tab's own subscription, for as long as its scope
  readonly subscribe: Effect.Effect<PubSub.Subscription<Told>, never, Scope.Scope> = PubSub.subscribe(this.pubsub);

  tell(told: Told): void {
    Effect.runSync(PubSub.publish(this.pubsub, told));
  }

  // Follows `upstream`'s feed at `base` until interrupted: each change drops what `kept` holds and reaches the tabs, and
  // a reset tells them everything of it may have changed. While the feed is down nothing is kept (and the tabs are not
  // told: a stream resumed with its last seq brings what changed meanwhile).
  follow(upstream: string, base: string, kept: readonly Kept[], options?: FollowOptions): Effect.Effect<never> {
    const changed = (live: boolean) => {
      for (const k of kept) k.changed(live);
    };
    return follow(
      base,
      {
        change: (e) => {
          changed(true);
          this.tell({ upstream, topic: e.topic, id: e.id });
        },
        reset: () => {
          changed(true);
          this.tell({ upstream, topic: '', id: '' });
        },
        down: () => {
          changed(false);
        },
      },
      options,
    );
  }
}

// The names a viewer's tab is told for a change: `<upstream>:<topic>`, a person's inbox to that person alone, and the
// upstream's name alone when anything of it may have changed.
export function screensOf(told: Told, email: string): string[] {
  if (!told.topic) return [told.upstream];
  if (told.topic === 'inbox') return told.id.toLowerCase() === email.toLowerCase() ? [`${told.upstream}:inbox`] : [];
  return [`${told.upstream}:${told.topic}`];
}
