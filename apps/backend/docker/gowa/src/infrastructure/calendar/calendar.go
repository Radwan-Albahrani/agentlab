// Package calendar keeps WhatsApp's events (the card with Going / Maybe / Can't go) and their answers, which the bridge
// otherwise drops. Added by agentlab on top of the upstream bridge; see apps/backend/docker/gowa/README.md.
package calendar

import (
	"context"
	"encoding/json"
	"strings"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

// Place is where an event is held.
type Place struct {
	Name      string  `json:"name,omitempty"`
	Address   string  `json:"address,omitempty"`
	Latitude  float64 `json:"latitude,omitempty"`
	Longitude float64 `json:"longitude,omitempty"`
}

// Event is an event's details; times are epoch seconds.
type Event struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Location    *Place `json:"location,omitempty"`
	Start       int64  `json:"start_time"`
	End         int64  `json:"end_time,omitempty"`
	Canceled    bool   `json:"canceled,omitempty"`
	ExtraGuests bool   `json:"extra_guests_allowed,omitempty"`
	Reminder    *int64 `json:"reminder_offset_sec,omitempty"`
	InviteID    string `json:"invite_id,omitempty"` // an invite to an event kept on WhatsApp's servers (invite.go)
}

// Answer is one person's latest answer.
type Answer struct {
	JID      string `json:"jid"`
	Name     string `json:"name,omitempty"` // an invited guest's, as WhatsApp's server says it
	Response string `json:"response"`
	Guests   int32  `json:"guests,omitempty"`
	At       int64  `json:"at"`
}

// Record is an event with its answers; Complete is false when earlier answers may be missing.
type Record struct {
	ID       string   `json:"id"`
	Chat     string   `json:"chat"`
	Creator  string   `json:"creator,omitempty"`
	FromMe   bool     `json:"from_me,omitempty"`
	Event    *Event   `json:"event"`
	Answers  []Answer `json:"answers"`
	Complete bool     `json:"complete"`
	Members  []string `json:"members,omitempty"`
	Invited  bool     `json:"invited,omitempty"` // the answers are WhatsApp's own list of who is invited
	Unread   string   `json:"unread,omitempty"`  // why that list could not be read (Unread in invite.go)
}

var responses = map[waE2E.EventResponseMessage_EventResponseType]string{
	waE2E.EventResponseMessage_GOING:     "going",
	waE2E.EventResponseMessage_NOT_GOING: "not_going",
	waE2E.EventResponseMessage_MAYBE:     "maybe",
}

// FromMessage reads the details of an event message.
func FromMessage(m *waE2E.EventMessage) *Event {
	if m == nil {
		return nil
	}
	e := &Event{
		Name:        m.GetName(),
		Description: m.GetDescription(),
		Start:       m.GetStartTime(),
		End:         m.GetEndTime(),
		Canceled:    m.GetIsCanceled(),
		ExtraGuests: m.GetExtraGuestsAllowed(),
	}
	if m.GetHasReminder() {
		offset := m.GetReminderOffsetSec()
		e.Reminder = &offset
	}
	if at := m.GetLocation(); at != nil {
		e.Location = &Place{
			Name:      at.GetName(),
			Address:   at.GetAddress(),
			Latitude:  at.GetDegreesLatitude(),
			Longitude: at.GetDegreesLongitude(),
		}
	}
	return e
}

// Message is the event message WhatsApp's own apps send for these details.
func (e Event) Message() *waE2E.EventMessage {
	m := &waE2E.EventMessage{
		Name:               proto.String(e.Name),
		StartTime:          proto.Int64(e.Start),
		ExtraGuestsAllowed: proto.Bool(e.ExtraGuests),
		IsCanceled:         proto.Bool(e.Canceled),
		IsScheduleCall:     proto.Bool(false),
		HasReminder:        proto.Bool(e.Reminder != nil),
	}
	if e.Reminder != nil {
		m.ReminderOffsetSec = proto.Int64(*e.Reminder)
	}
	if e.Description != "" {
		m.Description = proto.String(e.Description)
	}
	if e.End != 0 {
		m.EndTime = proto.Int64(e.End)
	}
	if at := e.Location; at != nil {
		m.Location = &waE2E.LocationMessage{Name: proto.String(at.Name)}
		if at.Address != "" {
			m.Location.Address = proto.String(at.Address)
		}
		if at.Latitude != 0 || at.Longitude != 0 {
			m.Location.DegreesLatitude = proto.Float64(at.Latitude)
			m.Location.DegreesLongitude = proto.Float64(at.Longitude)
		}
	}
	return m
}

// Phone is the number form of a JID when WhatsApp knows it, else the JID as it is.
func Phone(ctx context.Context, client *whatsmeow.Client, jid types.JID) string {
	jid = jid.ToNonAD()
	if jid.Server == types.HiddenUserServer && client != nil && client.Store != nil && client.Store.LIDs != nil {
		if pn, err := client.Store.LIDs.GetPNForLID(ctx, jid); err == nil && !pn.IsEmpty() {
			return pn.ToNonAD().String()
		}
	}
	return jid.String()
}

func device(client *whatsmeow.Client) string {
	if client == nil || client.Store == nil || client.Store.ID == nil {
		return ""
	}
	return client.Store.ID.User
}

// Update is what a live message did to an event: it made or changed one, or answered one.
type Update struct {
	EventID string
	Edit    bool
	Answer  *Answer
}

// Capture keeps what a live message says about an event; nil when it says nothing.
func Capture(ctx context.Context, client *whatsmeow.Client, evt *events.Message) *Update {
	if evt == nil || evt.Message == nil || device(client) == "" {
		return nil
	}
	msg := unwrap(evt.Message)
	chat := Phone(ctx, client, evt.Info.Chat)
	if made := In(msg); made != nil {
		if evt.SourceWebMsg != nil { // the phone sent it again, with the answers it knows
			CaptureHistory(ctx, client, evt.Info.Chat, evt.SourceWebMsg)
			return &Update{EventID: evt.Info.ID}
		}
		put(client, Record{
			ID: evt.Info.ID, Chat: chat, Creator: Phone(ctx, client, evt.Info.Sender),
			FromMe: evt.Info.IsFromMe, Event: made, Complete: made.InviteID == "",
		})
		return &Update{EventID: evt.Info.ID}
	}
	if enc := msg.GetEncEventResponseMessage(); enc != nil {
		id := enc.GetEventCreationMessageKey().GetID()
		plain, err := client.DangerousInternals().DecryptMsgSecret(
			ctx, evt, whatsmeow.EncSecretEventResponse, enc, enc.GetEventCreationMessageKey())
		if err != nil {
			warn("an event answer could not be read", err)
			missed(client, id)
			return &Update{EventID: id}
		}
		var said waE2E.EventResponseMessage
		if err := proto.Unmarshal(plain, &said); err != nil {
			warn("an event answer could not be read", err)
			return &Update{EventID: id}
		}
		at := said.GetTimestampMS()
		if at == 0 {
			at = evt.Info.Timestamp.UnixMilli()
		}
		a := Answer{JID: Phone(ctx, client, evt.Info.Sender), Response: responses[said.GetResponse()],
			Guests: said.GetExtraGuestCount(), At: at}
		answer(client, id, a)
		return &Update{EventID: id, Answer: &a}
	}
	if enc := msg.GetSecretEncryptedMessage(); enc.GetSecretEncType() == waE2E.SecretEncryptedMessage_EVENT_EDIT {
		id := enc.GetTargetMessageKey().GetID()
		copied := *evt
		copied.Message = msg
		plain, err := client.DecryptSecretEncryptedMessage(ctx, &copied)
		if err != nil {
			warn("a change to an event could not be read", err)
			return &Update{EventID: id, Edit: true}
		}
		if now := editedEvent(plain); now != nil {
			change(client, id, chat, FromMessage(now))
		}
		return &Update{EventID: id, Edit: true}
	}
	return nil
}

// The event inside a decrypted change, whichever way the sender wrapped it.
func editedEvent(m *waE2E.Message) *waE2E.EventMessage {
	m = unwrap(m)
	if inner := m.GetProtocolMessage().GetEditedMessage(); inner != nil {
		m = unwrap(inner)
	}
	return m.GetEventMessage()
}

func unwrap(m *waE2E.Message) *waE2E.Message {
	for range 5 {
		switch {
		case m.GetDeviceSentMessage().GetMessage() != nil:
			m = m.GetDeviceSentMessage().GetMessage()
		case m.GetEphemeralMessage().GetMessage() != nil:
			m = m.GetEphemeralMessage().GetMessage()
		case m.GetViewOnceMessage().GetMessage() != nil:
			m = m.GetViewOnceMessage().GetMessage()
		case m.GetEditedMessage().GetMessage() != nil:
			m = m.GetEditedMessage().GetMessage()
		default:
			return m
		}
	}
	return m
}

// CaptureHistory keeps an event the phone sent from its history, with the answers it had already read. With none, there
// may be some it did not say.
func CaptureHistory(ctx context.Context, client *whatsmeow.Client, chat types.JID, msg *waWeb.WebMessageInfo) {
	made := In(unwrap(msg.GetMessage()))
	id := msg.GetKey().GetID()
	if made == nil || id == "" || device(client) == "" {
		return
	}
	sender := func(fromMe bool, participant, remote string) types.JID {
		if fromMe {
			return client.Store.GetJID()
		}
		for _, raw := range []string{participant, remote} {
			if jid, err := types.ParseJID(raw); err == nil && jid.Server != types.GroupServer && !jid.IsEmpty() {
				return jid
			}
		}
		return types.EmptyJID
	}
	key := msg.GetKey()
	creator := sender(key.GetFromMe(), firstOf(key.GetParticipant(), msg.GetParticipant()), chat.String())
	put(client, Record{
		ID: id, Chat: Phone(ctx, client, chat), Creator: Phone(ctx, client, creator),
		FromMe: key.GetFromMe(), Event: made, Complete: len(msg.GetEventResponses()) > 0,
	})
	for _, r := range msg.GetEventResponses() {
		by := r.GetEventResponseMessageKey()
		who := sender(by.GetFromMe(), by.GetParticipant(), by.GetRemoteJID())
		said := r.GetEventResponseMessage()
		if who.IsEmpty() || said == nil {
			continue
		}
		answer(client, id, Answer{JID: Phone(ctx, client, who), Response: responses[said.GetResponse()],
			Guests: said.GetExtraGuestCount(), At: firstNonZero(said.GetTimestampMS(), r.GetTimestampMS())})
	}
}

func firstOf(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}

func firstNonZero(a, b int64) int64 {
	if a != 0 {
		return a
	}
	return b
}

// Quoted is the event a reply quotes, as the reply itself carried it.
func Quoted(msg *waE2E.Message) (string, *Event) {
	msg = unwrap(msg)
	for _, ci := range []*waE2E.ContextInfo{
		msg.GetExtendedTextMessage().GetContextInfo(),
		msg.GetImageMessage().GetContextInfo(),
		msg.GetVideoMessage().GetContextInfo(),
		msg.GetDocumentMessage().GetContextInfo(),
		msg.GetAudioMessage().GetContextInfo(),
		msg.GetStickerMessage().GetContextInfo(),
	} {
		if e := In(unwrap(ci.GetQuotedMessage())); e != nil {
			return ci.GetStanzaID(), e
		}
	}
	return "", nil
}

// Changed keeps a change this bridge made to an event.
func Changed(ctx context.Context, client *whatsmeow.Client, chat types.JID, id string, e Event) {
	change(client, id, Phone(ctx, client, chat), &e)
}

// Sent keeps an event this bridge sent: WhatsApp never echoes it back.
func Sent(ctx context.Context, client *whatsmeow.Client, chat types.JID, id string, e Event) {
	put(client, Record{
		ID: id, Chat: Phone(ctx, client, chat), Creator: Phone(ctx, client, client.Store.GetJID()),
		FromMe: true, Event: &e, Complete: true,
	})
}

func encode(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
