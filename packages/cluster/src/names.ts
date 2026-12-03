// What an agent id, a companion name and an email address may be: one rule for agentctl, the host, the hub and the agent.

export const ID = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$|^[a-z]$/; // an agent: its container, network and host names
export const COMPANION_NAME = /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/; // a companion: its folders, container, requests
export const RESERVED: ReadonlySet<string> = new Set(['edge', 'gate', 'hub', 'coolify', 'core', 'tinyauth']);
export const EMAIL = /^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/; // who signs in; never a '/', as it can name a folder
export const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/; // one DNS label: a host name with no dots

// The chat apps a companion can live in; the first of a companion's list is its home app.
export const CHAT_APPS = ['slack', 'telegram', 'whatsapp'] as const;
export type ChatApp = (typeof CHAT_APPS)[number];

export function isAgentId(value: string): boolean {
  return ID.test(value) && !RESERVED.has(value);
}

export function isCompanionName(value: string): boolean {
  return COMPANION_NAME.test(value);
}
