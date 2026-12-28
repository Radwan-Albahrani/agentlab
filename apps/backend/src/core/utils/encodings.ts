// A built file's compressed copies, which its build left beside it, and which of them an asker takes.
export type Encoding = 'br' | 'gzip' | '';

// What the build names a file's compressed copies.
export const SUFFIX: Record<Encoding, string> = { br: '.br', gzip: '.gz', '': '' };

// The encodings the asker takes, best first; as it is, always.
export function encodingsOf(accept: string | null): readonly Encoding[] {
  const taken = new Set(
    (accept ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => !/;\s*q=0(?:\.0*)?$/.test(part))
      .map((part) => part.split(';')[0]),
  );
  return [...(['br', 'gzip'] as const).filter((e) => taken.has(e)), ''];
}
