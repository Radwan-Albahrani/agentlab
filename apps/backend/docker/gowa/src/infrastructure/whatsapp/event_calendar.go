package whatsapp

import (
	"context"

	"github.com/aldinokemal/go-whatsapp-web-multidevice/infrastructure/calendar"
	"github.com/aldinokemal/go-whatsapp-web-multidevice/pkg/utils"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// The hooks call these, so the upstream files need no new imports.
func captureCalendar(ctx context.Context, client *whatsmeow.Client, evt *events.Message) {
	calendar.Capture(ctx, client, evt)
}

func captureCalendarHistory(ctx context.Context, client *whatsmeow.Client, chat types.JID, msg *waWeb.WebMessageInfo) {
	calendar.CaptureHistory(ctx, client, chat, msg)
}

// What a webhook says of an event: the event a message is, the one it quotes, or the answer or change it is.
func calendarPayload(ctx context.Context, client *whatsmeow.Client, evt *events.Message, payload map[string]any) bool {
	msg := utils.UnwrapMessage(evt.Message)
	if made := calendar.FromMessage(msg.GetEventMessage()); made != nil {
		payload["event"] = made
		return true
	}
	if id, quoted := calendar.Quoted(evt.Message); quoted != nil {
		payload["quoted_event"] = map[string]any{"id": id, "event": quoted}
		return false
	}
	if enc := msg.GetEncEventResponseMessage(); enc != nil {
		payload["event_answer"] = map[string]any{"event_id": enc.GetEventCreationMessageKey().GetID()}
		return true
	}
	if enc := msg.GetSecretEncryptedMessage(); enc.GetSecretEncType() == waE2E.SecretEncryptedMessage_EVENT_EDIT {
		payload["event_update"] = map[string]any{"event_id": enc.GetTargetMessageKey().GetID()}
		return true
	}
	return false
}
