// The Docket MCP tools, after Linear's MCP server: what an agent's chats may do on the boards its owner gave it and the
// issues assigned to it, one file per group over the issues, boards and comments services.
import { boardTools } from './boards.mcp.ts';
import { commentTools } from './comments.mcp.ts';
import { issueTools } from './issues.mcp.ts';
import type { Def } from './utils/tool.ts';

const GROUPS: Record<string, Def> = { ...issueTools, ...boardTools, ...commentTools };

// The order the tools are listed in to a chat.
const ORDER = [
  'list_issues',
  'list_my_issues',
  'get_issue',
  'list_comments',
  'get_issue_history',
  'get_branch_name',
  'list_boards',
  'list_statuses',
  'list_labels',
  'list_projects',
  'list_cycles',
  'list_members',
  'create_issue',
  'create_sub_issue',
  'update_issue',
  'add_relation',
  'remove_relation',
  'add_link',
  'remove_link',
  'move_to_board',
  'create_comment',
  'resolve_thread',
  'react',
  'start_work',
];

export const DEFS: Record<string, Def> = Object.fromEntries(ORDER.map((name) => [name, GROUPS[name] as Def]));
