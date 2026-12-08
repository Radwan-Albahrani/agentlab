// Bytes as a number of gigabytes, the number alone: the caller adds its label. 'binary' is 2^30 bytes (GiB, what disks
// and the storage budget count), 'decimal' is 1e9 (what a disk's box says).
export type ByteBase = 'binary' | 'decimal';

export const GIB = 2 ** 30;

export function gigabytes(bytes: number, digits = 1, base: ByteBase = 'binary'): string {
  return (bytes / (base === 'binary' ? GIB : 1e9)).toFixed(digits);
}
