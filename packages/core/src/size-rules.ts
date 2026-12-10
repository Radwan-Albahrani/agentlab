// Bytes as a number of gigabytes, the number alone: the caller adds its label. 'binary' is 2^30 bytes (GiB, what disks
// and the storage budget count), 'decimal' is 1e9 (what a disk's box says).
export type ByteBase = 'binary' | 'decimal';

export const GIB = 2 ** 30;

export function gigabytes(bytes: number, digits = 1, base: ByteBase = 'binary'): string {
  return (bytes / (base === 'binary' ? GIB : 1e9)).toFixed(digits);
}

/** Decimal bytes in the unit that fits: "820 kB", "9.5 MB", "47 MB", "1.20 GB". */
export function bytesText(bytes: number): string {
  if (bytes < 1e6) return `${Math.round(bytes / 1e3)} kB`;
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
  return `${gigabytes(bytes, 2, 'decimal')} GB`;
}
