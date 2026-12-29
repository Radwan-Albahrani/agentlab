// The PostToolUse hook of Claude Code and Codex for T3's pull_request_create: the pull request it opened, and the
// answer that puts a note in front of the model.
import { z } from 'zod';
import { pullOf } from './shapes.ts';

const Input = z.object({
  cwd: z.string(),
  tool_input: z.looseObject({ stack: z.boolean().optional() }).optional(),
  tool_response: z.unknown(),
});

// The result is MCP content in one product and the object itself in another: the first {number, url} in it.
function urlIn(value: unknown, depth = 0): string | undefined {
  if (depth > 6) return undefined;
  if (typeof value === 'string') {
    if (!value.startsWith('{') && !value.startsWith('[')) return undefined;
    try {
      return urlIn(JSON.parse(value), depth + 1);
    } catch {
      return undefined;
    }
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { number, url } = value as { number?: unknown; url?: unknown };
  if (typeof number === 'number' && typeof url === 'string' && pullOf(url)) return url;
  for (const inner of Object.values(value)) {
    const found = urlIn(inner, depth + 1);
    if (found) return found;
  }
  return undefined;
}

export function hookOpened(input: string): { dir: string; url: string } | undefined {
  let json: unknown;
  try {
    json = JSON.parse(input);
  } catch {
    return undefined;
  }
  const parsed = Input.safeParse(json).data;
  if (!parsed || parsed.tool_input?.stack === false) return undefined; // asked not to stack
  const url = urlIn(parsed.tool_response);
  return url ? { dir: parsed.cwd, url } : undefined;
}

export function hookAnswer(note: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note } });
}
