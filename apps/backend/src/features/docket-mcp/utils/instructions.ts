// What the server tells a model about Docket when a chat opens.
export const INSTRUCTIONS = [
  'Docket is the cluster’s issue tracker and works like Linear. You see the boards your owner gave you (list_boards) ' +
    'and the issues assigned to you. Issues are named by identifier (ENG-12; one synced with Linear keeps its Linear key).',
  '- Read before you act: get_issue returns the whole issue in one call: status, people, relations, sub-issues, ' +
    'links and PRs, the agent run, comment threads and recent history. list_issues and list_my_issues find issues; ' +
    'list_statuses, list_labels, list_projects, list_cycles and list_members give the names fields take.',
  '- One call does it: update_issue sets the status, comments and links together, and changes part of a description ' +
    '(description_edits, description_append) without sending it again. For two or more issues use create_issues and ' +
    'update_issues, never one call each.',
  '- Docket answers at once. Never put its calls in the same step after a slow command (tests, a build, a push): ' +
    'they wait until it ends. Call Docket first, or in a step of its own.',
  '- A status has a type: backlog, unstarted, started, completed or canceled. Completed and canceled (duplicates ' +
    'too) are closed: never start or work on a closed issue; a person reopens it (but see your agents’ board).',
  '- An issue blocked by an open issue (waiting_on) is not yours to start: say so, or work on its blocker.',
  '- Relations are Linear’s: blocks / blocked by, related, duplicate of / duplicated by; a parent has sub-issues. ' +
    'Cycles, milestones and Linear-only people come from Linear and are read-only.',
  '- Priority: 1 urgent, 2 high, 3 medium, 4 low, 0 none.',
  '- start_work assigns the issue to you and puts it in Ready; the board’s pipeline runs it. While an agent works ' +
    'on an issue only its owner moves it.',
  '- Your owner’s agents’ board (list_boards: agents_board) is yours to run: create, start_work (also on a closed ' +
    'issue), stop_work, resume_work, answer_run and archive_issue, without asking. What you write there starts ' +
    'without their OK; what a companion writes waits for it. A run your owner stopped (get_issue’s history says who) ' +
    'stays stopped until they ask for it.',
  '- Keep a card on your agents’ board for work of yours that will take over ten minutes, waits for a person, an ' +
    'answer or a date, or is still open when your turn ends: create_issue, or update_issue on its card, with here ' +
    '(no run starts). None for a question, a lookup, a quick change, a review or a PR watch. Comment what really ' +
    'changed; end with the outcome in a line or two, then Done, or Canceled with why. Name it with its link in half ' +
    'a line to your owner, and to nobody else.',
  '- Write an issue for someone who knows nothing of your chat: what goes wrong and for whom, since when and how ' +
    'often, the cause if known, what was ruled out, what nobody verified, the repository and links. Drop one only ' +
    'with a comment saying why, then move it to a canceled status.',
  '- What you change or say shows under your name in the issue’s history. Merging, deleting, approving a plan and ' +
    'your owner’s Start are theirs, on the hub; so is stopping or archiving on any other board.',
].join('\n');
