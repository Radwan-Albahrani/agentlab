export interface Opened {
  address: string; // the tunnel's address, without a path
  stop(): Promise<void>;
  exited: Promise<void>; // the tunnel went away by itself
}
