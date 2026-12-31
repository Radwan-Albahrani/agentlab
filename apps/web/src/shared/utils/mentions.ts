// @mentions in shown Markdown: a remark plugin that marks the handles its caller knows, found by the backend's rule.
import { mentionSpans } from '@agentlab/core/docket-rules';

export interface Mentions {
  handles: ReadonlySet<string>; // lowercased
  me: string; // the viewer's own handle
}

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: { hName: string; hProperties: Record<string, string> };
}

// a link's words stay the link's; code is no text node
const KEPT = new Set(['link', 'linkReference']);

function split(value: string, { handles, me }: Mentions): MdNode[] {
  const out: MdNode[] = [];
  let from = 0;
  for (const s of mentionSpans(value)) {
    if (!handles.has(s.handle)) continue;
    if (s.start > from) out.push({ type: 'text', value: value.slice(from, s.start) });
    out.push({
      type: 'mention',
      data: { hName: 'span', hProperties: { dataMention: s.handle === me ? 'me' : 'other' } },
      children: [{ type: 'text', value: value.slice(s.start, s.end) }],
    });
    from = s.end;
  }
  if (from < value.length) out.push({ type: 'text', value: value.slice(from) });
  return out;
}

function walk(node: MdNode, mentions: Mentions) {
  if (!node.children || KEPT.has(node.type)) return;
  node.children = node.children.flatMap((child) => {
    if (child.type === 'text') return split(child.value ?? '', mentions);
    walk(child, mentions);
    return [child];
  });
}

export const remarkMentions = (mentions: Mentions) => (tree: MdNode) => {
  walk(tree, mentions);
};
