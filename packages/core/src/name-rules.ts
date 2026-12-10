// Name rules without Zod, so the web app can use them too.

export const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/; // one DNS label: a host name with no dots
