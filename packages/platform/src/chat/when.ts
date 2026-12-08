// Every time the companion shows people, in one place: a 12-hour clock with AM/PM, never 24-hour. Machine times (T3's
// ISO stamps, the log, ISO times handed to the agent) are not for people and stay ISO.
//   time   1:50 PM
//   day    Thu 1:50 PM
//   date   Thu Oct 30, 1:50 PM
//   stamp  Nov 7, 4:45 PM            (lines of a transcript)
//   near   1:50 PM within a day of now, else Thu 1:50 PM
export type Form = 'time' | 'day' | 'date' | 'stamp' | 'near';

export const RULE = 'Write every time for people on a 12-hour clock with AM or PM (2:30 PM), never 24-hour (14:30).';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function nowSeconds(): number {
  return Date.now() / 1000;
}

// `ts` (epoch seconds; undefined: now) in the named form, in the cluster's local time.
export function say(ts?: number | null, form: Form = 'time'): string {
  const at = ts ?? nowSeconds();
  const shape = form === 'near' ? (Math.abs(at - nowSeconds()) <= 86400 ? 'time' : 'day') : form;
  const d = new Date(at * 1000);
  const clock = `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
  const day = DAYS[d.getDay()] ?? '';
  const month = MONTHS[d.getMonth()] ?? '';
  switch (shape) {
    case 'time':
      return clock;
    case 'day':
      return `${day} ${clock}`;
    case 'date':
      return `${day} ${month} ${d.getDate()}, ${clock}`;
    case 'stamp':
      return `${month} ${d.getDate()}, ${clock}`;
  }
}
