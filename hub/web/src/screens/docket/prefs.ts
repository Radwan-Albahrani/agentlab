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

/** Which of a list's sections are folded, remembered under `key`; `fallback` until one is folded or opened. */
export function useFolded(key: string, fallback: string[]): [Set<string>, (section: string) => void] {
  const [folded, setFolded] = useState<string[]>(() => {
    try {
      const kept: unknown = JSON.parse(read(key) ?? 'null');
      return Array.isArray(kept) ? kept.filter((k): k is string => typeof k === 'string') : fallback;
    } catch {
      return fallback;
    }
  });
  return [
    new Set(folded),
    (section: string) => {
      const next = folded.includes(section) ? folded.filter((k) => k !== section) : [...folded, section];
      setFolded(next);
      write(key, JSON.stringify(next));
    },
  ];
}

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
