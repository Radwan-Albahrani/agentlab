// An admin's "Instructions for everyone": one text every agent gets in its instructions. No imports: the web app uses it.
export const INSTRUCTIONS_MAX = 8000; // characters: it goes into every chat
export const INSTRUCTIONS_FILE = 'instructions.md';
export const INSTRUCTIONS_IN_AGENT = '/etc/agentlab-shared'; // the folder every agent mounts read-only

// The text as it is kept: LF line endings, nothing but space being nothing.
export const tidyInstructions = (text: string): string => (text.trim() ? text.replace(/\r\n?/g, '\n') : '');
