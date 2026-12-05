import {
  accessOf,
  attachLine,
  canPause,
  canResume,
  lifeLine,
  lifePill,
  missingSecrets,
  showsLinking,
  triggerProblem,
  triggersOf,
} from './channels';

test('a state reads as a pill; no state is the service not answering', () => {
  expect(lifePill('live')).toEqual(['Live', 'ok']);
  expect(lifePill('pairing')).toEqual(['Needs you', 'warn']);
  expect(lifePill(null)).toEqual(['No answer', 'idle']);
});

test('the detail comes first, else the reason', () => {
  expect(lifeLine({ detail: 'waiting for the QR code', reason: 'x' })).toBe('waiting for the QR code');
  expect(lifeLine({ detail: '', reason: 'token rejected' })).toBe('token rejected');
  expect(lifeLine({ detail: '', reason: null })).toBe('');
});

test('pause and resume only where they mean something', () => {
  expect(canPause('live')).toBe(true);
  expect(canPause('failed')).toBe(true);
  expect(canPause('paused')).toBe(false);
  expect(canPause(null)).toBe(false);
  expect(canResume('paused')).toBe(true);
  expect(canResume('live')).toBe(false);
});

test('a device channel shows its linking until it is linked, or while a code comes', () => {
  const device = { pairing: 'device' } as const;
  expect(showsLinking({ state: 'pairing', link: null }, device)).toBe(true);
  expect(showsLinking({ state: 'live', link: null }, device)).toBe(false);
  expect(showsLinking({ state: 'live', link: { state: 'qr', qr: 'x' } }, device)).toBe(true);
  expect(showsLinking({ state: 'pairing', link: null }, { pairing: 'bot' })).toBe(false);
  expect(showsLinking({ state: 'pairing', link: null }, undefined)).toBe(false);
});

test('counts the required secrets not set', () => {
  const s = (required: boolean, set: boolean) => ({ file: 'f', label: 'l', how: '', required, set });
  expect(missingSecrets({ secrets: [s(true, false), s(false, false), s(true, true)] })).toBe(1);
});

test('triggers take their / and come once each', () => {
  expect(triggersOf('helper, /h  /Helper')).toEqual(['/helper', '/h']);
  expect(triggersOf('  ')).toEqual([]);
});

test('triggers are refused as the hub would', () => {
  expect(triggerProblem(['/a', '/b'])).toBe('');
  expect(triggerProblem(['/a', '/b', '/c', '/d', '/e', '/f'])).toBe('Five trigger words at most.');
  expect(triggerProblem(['/no-dash'])).toBe('/no-dash: a trigger is a / and up to 30 letters or digits.');
});

test('access ids split on commas, spaces and lines', () => {
  expect(accessOf('U1, U2\nU3 U1')).toEqual(['U1', 'U2', 'U3']);
});

test('how a companion is called on a channel', () => {
  expect(attachLine({ default: true, words: ['/helper', '@Helper'] })).toBe('Default · /helper · @Helper');
  expect(attachLine({ default: false, words: [] })).toBe('');
});
