// A file of the build as it is sent: compressed when the asker takes that and the build script left one beside it.
import type { Encoding } from '@/core/utils/encodings.ts';

export interface Served {
  readonly body: Uint8Array;
  readonly digest: string; // of the file, not of what is sent
  readonly encoding: Encoding;
}
