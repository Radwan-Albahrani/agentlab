// A failed job as one log line. An upstream that answers with an HTTP error says its status (and the host the request
// went to, which the call that made it put on the error): never the page it answered with, which can be a whole
// HTML document.
const HTML = /<(!doctype|html)\b/i;
const LINE_MAX = 300;

export interface Upstream extends Error {
  status?: number;
  host?: string;
}

// `error` marked with the host its request went to; the error itself, so what tells it apart (its class) stays.
export function fromHost<E extends Error>(error: E, host: string): E {
  (error as Upstream).host = host;
  return error;
}

export function failureLine(error: Error): string {
  const { status, host } = error as Upstream;
  const page = error.message.search(HTML);
  if (typeof status === 'number' && status > 0) {
    // what the upstream said in words (a GraphQL error), when it said any and did not answer with a page
    const first = page >= 0 ? '' : (error.message.split('\n')[0] ?? '');
    const words = first && first.length <= LINE_MAX && !first.startsWith('GraphQL Error (Code') ? `: ${first}` : '';
    return `the upstream answered ${status}${host ? ` (${host})` : ''}${words}`;
  }
  if (page >= 0) return `${error.message.slice(0, page).replace(/[\s:-]+$/, '')} (a page, left out)`.slice(0, LINE_MAX);
  return (error.message.split('\n')[0] ?? '').slice(0, LINE_MAX);
}
