import { useState } from 'react';

// How each person likes to see Docket, kept in their browser: storage can be off (a private tab) or full, so every
// read and write may fail and the page works without it.

function read(key: string): string | null {
  try {
    return localStorage.getItem(`docket.${key}`);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(`docket.${key}`, value);
  } catch {
    /* not kept: it still applies on this page */
  }
}

/** The last board opened (its key), '' before one was. */
export const lastBoard = () => read('board') ?? '';
export const keepBoard = (key: string) => {
  write('board', key);
};

/** A remembered choice among `options`, `fallback` until one is made. */
export function usePref<V extends string>(key: string, options: readonly V[], fallback: V): [V, (v: V) => void] {
  const [value, setValue] = useState<V | null>(() => {
    const kept = read(key);
    return options.find((o) => o === kept) ?? null;
  });
  return [
    value ?? fallback,
    (v: V) => {
      setValue(v);
      write(key, v);
    },
  ];
}
