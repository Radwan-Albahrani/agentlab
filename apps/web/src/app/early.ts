// A script of its own that runs as soon as it is here (vite.config.ts puts it in the page): the opened page's code
// downloads beside the app's, not after it.
import { routeAt } from './shell/routes';

try {
  await routeAt(location.pathname)?.load();
} catch {
  // the app asks again, and says so
}
