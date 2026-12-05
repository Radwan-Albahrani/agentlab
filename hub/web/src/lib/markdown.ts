import { EMOJI } from './emoji';

/** :shortcodes: as emoji; one it doesn't know stays as typed. */
export const emojify = (s: string) => s.replace(/:([a-z0-9_+-]+):/g, (code, name: string) => EMOJI[name] ?? code);

// Slack's own markup (mrkdwn) next to Markdown: *bold* is Markdown's italic, ~strike~ its ~~strike~~, links are
// <url|label>, and & < > arrive escaped. Code spans and blocks are left exactly as written.
const CODE = /(```[\s\S]*?```|`[^`\n]+`)/;

function slackSpan(s: string): string {
  return s
    .replace(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, '[$2]($1)')
    .replace(/<(https?:\/\/[^|>\s]+)>/g, '$1')
    .replace(/<mailto:([^|>]+)\|([^>]+)>/g, '[$2](mailto:$1)')
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1')
    .replace(/<!(here|channel|everyone)>/g, '@$1')
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, '$1**$2**')
    .replace(/(^|[^\w~])~(?!\s)([^~\n]+?)(?<!\s)~(?![\w~])/g, '$1~~$2~~')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Slack mrkdwn as Markdown (code untouched). */
export function fromSlack(s: string): string {
  return s
    .split(CODE)
    .map((part, i) => (i % 2 ? part : slackSpan(part)))
    .join('');
}

/** :shortcodes: as emoji, and <url|label> links (written by the companion in any text) as Markdown links, outside
 * code. */
export function tidy(s: string): string {
  return s
    .split(CODE)
    .map((part, i) =>
      i % 2
        ? part
        : emojify(part.replace(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, '[$2]($1)').replace(/<(https?:\/\/[^|>\s]+)>/g, '$1')),
    )
    .join('');
}

const LINK = /\[([^\]]+)\]\(([^)\s]+)\)/g;

/** The links in Markdown, as [text, address] pairs. */
export const linksIn = (s: string): [string, string][] => [...s.matchAll(LINK)].map((m) => [m[1] ?? '', m[2] ?? '']);

/** Markdown with each link turned into its text: for a line that can't hold a control (a row's detail). */
export const unlinked = (s: string) => s.replace(LINK, '$1');
