// T3 Connect (T3's cloud relay): what the cluster allows ([t3] connect, [[agents]] t3_connect) and the hub's names for it.

// cluster.toml's values: true remote access too, 'publish' phone notifications only, false neither
export type T3Allowed = boolean | 'publish';

export const T3_CHOICES = ['off', 'publish', 'remote'] as const;
export type T3Choice = (typeof T3_CHOICES)[number];

export const T3_CHOICE_WORDS: Readonly<Record<T3Choice, string>> = {
  off: 'Off',
  publish: 'Notifications only',
  remote: 'Notifications and remote access',
};

export const t3Choice = (allowed: T3Allowed): T3Choice =>
  allowed === 'publish' ? 'publish' : allowed ? 'remote' : 'off';

export const t3Allowed = (choice: T3Choice): T3Allowed => (choice === 'publish' ? 'publish' : choice === 'remote');
