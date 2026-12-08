// The safety floor: what no companion, hook or setting can loosen, checked on every send after the hooks had their say.
// - a paused (or removed) channel sends nothing;
// - WhatsApp writes only in the owner's self chat or a chat someone wrote to it in during the last CONTACT_WINDOW
//   (the adapter's own maySend still holds on top of this);
// - every app: at most PER_MINUTE new messages a minute per channel, and at most NEW_PER_HOUR conversations an hour
//   that haven't written to the channel in CONTACT_WINDOW (never bulk messaging). Edits and reactions on what is there
//   don't count towards those (a turn's thinking line is edited every few seconds); what writes nothing at all (keep,
//   guestClosed, lines) passes once the channel isn't paused.
import type { ChatApp } from '@agentlab/core/chat-apps';
import type { ChannelState, Send } from '@agentlab/core/channels';

export const CONTACT_WINDOW = 24 * 3600;
export const PER_MINUTE = 30;
export const NEW_PER_HOUR = 5;

// Sends that write something new in a conversation (the others change or react to what is there).
const WRITES = new Set<Send['op']>(['post', 'noteOnly', 'startThread', 'upload', 'slackApi']);
// What reaches nobody: bookkeeping the transport keeps.
const SILENT = new Set<Send['op']>(['keep', 'guestClosed', 'lines']);

export interface FloorInput {
  app: ChatApp;
  state: ChannelState;
  own: readonly string[]; // the owner's own conversations on the app: their self chat, their DMs with the bot
  send: Send;
  contacted: (conversation: string, since: number) => boolean;
}

export class Floor {
  private sent: number[] = []; // epoch seconds of this channel's sends in the last minute
  private opened: number[] = []; // ...of its writes into uncontacted conversations in the last hour

  // '' when the send may go out, else why not (said back to the companion as the send's refusal).
  check(input: FloorInput, at = Date.now() / 1000): string {
    const { send } = input;
    if (input.state === 'paused' || input.state === 'removing' || input.state === 'removed') {
      return `not sent: this channel is ${input.state}`;
    }
    if (SILENT.has(send.op)) return '';
    const writes = WRITES.has(send.op) && !(send.op === 'slackApi' && send.method === 'chat.update');
    const own = input.own.includes(send.conversation);
    const heard = input.contacted(send.conversation, at - CONTACT_WINDOW);
    if (input.app === 'whatsapp' && !own && !heard) {
      return 'not sent: on WhatsApp a companion writes only in a chat that wrote to it';
    }
    this.sent = this.sent.filter((t) => at - t < 60);
    if (writes && this.sent.length >= PER_MINUTE)
      return `not sent: more than ${PER_MINUTE} messages a minute on this channel`;
    this.opened = this.opened.filter((t) => at - t < 3600);
    const opens = writes && !own && !heard;
    if (opens && this.opened.length >= NEW_PER_HOUR) {
      return `not sent: more than ${NEW_PER_HOUR} new conversations an hour on this channel`;
    }
    if (writes) this.sent.push(at);
    if (opens) this.opened.push(at);
    return '';
  }
}
