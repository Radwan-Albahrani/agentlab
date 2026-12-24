import { lazy, useState, type ComponentType } from 'react';
import { ROUTES, routeAt, type Load } from './routes';

/** A page of its own chunk. One already loaded opens as it is, without the loading rows a lazy one shows first. */
function pageOf(load: Load) {
  const Later = lazy(load);
  let Loaded: ComponentType | undefined;
  return {
    load: () =>
      load().then((m) => {
        Loaded = m.default;
      }),
    Page: () => {
      const [Shown] = useState(() => Loaded ?? Later);
      return <Shown />;
    },
  };
}

// one page per screen: Docket's stays as it is between its board and an issue
const made = new Map<Load, ReturnType<typeof pageOf>>();
const pageFor = (load: Load) => {
  const page = made.get(load) ?? pageOf(load);
  made.set(load, page);
  return page;
};

/** The pages but Needs you, by route: each loads at idle, or before the first paint when it is the one opened. */
export const LATER = [
  ...ROUTES.map(({ path, load }) => ({ path, ...pageFor(load) })),
  { path: '*', ...pageOf(() => import('./Missing')) },
];

const OPEN_MS = 150; // a page whose code takes longer opens with its loading rows

/** The code of the page at `path`, loaded before the app draws it. */
export function openPage(path: string): Promise<void> {
  const route = routeAt(path);
  const late = new Promise<void>((resolve) => {
    setTimeout(resolve, OPEN_MS);
  });
  return route
    ? Promise.race([
        pageFor(route.load)
          .load()
          .catch(() => undefined),
        late,
      ])
    : Promise.resolve();
}
