export interface Opened {
  address: string; // the connector address, ending in /mcp
  stop(): Promise<void>;
  exited: Promise<void>; // the tunnel went away by itself
}
