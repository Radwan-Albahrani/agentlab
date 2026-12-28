// A headless model call sent to one account of the agent's pool, not the one in use.
export interface Aim {
  url: string; // Claude's address for it
  codex: string[]; // Codex's arguments for it
}
