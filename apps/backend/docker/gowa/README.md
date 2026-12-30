# The WhatsApp bridge with events

The WhatsApp bridge is [go-whatsapp-web-multidevice](https://github.com/aldinokemal/go-whatsapp-web-multidevice) (GOWA,
MIT). No release of it can send or keep WhatsApp's events, so agentlab builds its own: upstream's image, by the digest
`versions.json` pins, with only the program replaced. Sending follows that project's closed pull request #784, closed
while the WhatsApp library of the time framed events as text; the one pinned now frames them as events.

## What it adds (REST only)

- `POST /send/event`: a new event.
- `POST /message/{id}/event`: change or cancel an event this account sent.
- `GET /event/{id}?phone=`: an event, who answered what, and a group's members.
- `POST /event/{id}/history`: ask the phone for the event again and for the messages before a known one; either
  carries the event with its answers.
- For an invite to an event kept on WhatsApp's servers, the read asks WhatsApp for the guest list as it is now, the way
  WhatsApp Web does (`src/infrastructure/calendar/web.go`): the linked device signs in to web.whatsapp.com with its own
  key and asks WhatsApp Web's own query. The session is kept in memory only. When WhatsApp replaces the query, its new
  number is looked up by name in WhatsApp Web's code. `unread` says why a list could not be read (`gone`, `failed`).
- Webhooks say `event`, `quoted_event`, `event_answer` and `event_update`.

Events and answers are kept in `storages/events.db`, beside the bridge's own files, whose schema is untouched. The linked
phone and every other file are the same, so swapping the program links nothing again.

## How it is built

`agentctl` builds it with the other images (`agentctl images build`, an apply, an update) when a WhatsApp channel
exists: one tag per pin and source. The source is the commit upstream's image says it was built from; Go checks each
module against `go.sum`. It builds on whatever GOWA the install pins (each install keeps its own pins), and every
update builds it, so an existing install gets it without a step.

A build that fails changes nothing: the bridge in use stays (the last one that built, even after the nightly upgrade
moves the pin), events are refused with the reason when there is none, and a new pin the patch no longer fits is held
back. A build that does not come up after its deploy is rolled back like any image and not tried again until the pin or
this folder changes. Only the program differs from upstream's image: the same folder and user, so the phone stays linked.

`hooks.patch` holds the few lines that call into upstream's code; everything else is in `src/`, copied over it.

## Dropping it

Once a release has `/send/event` and keeps event messages and answers, delete this folder,
`apps/agentctl/src/features/stacks/utils/bridge.ts` and its two callers, and move the transport to that release's routes.
