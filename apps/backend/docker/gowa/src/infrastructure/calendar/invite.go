package calendar

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
)

// WhatsApp Web's own query for an event people are invited to. WhatsApp numbers its queries: when it replaces this one,
// the number it has now is looked up by name in WhatsApp Web's code (web.go).
const (
	inviteQueryName = "WAWebSharableEventGetJobQuery"
	inviteQuery     = "29363136090034427"
)

// What WhatsApp's server says of an event that was deleted, or that this account is not invited to (any more).
var inviteGone = map[int]bool{5049008: true, 5049017: true}

// text is a value WhatsApp's server says as text or as a number.
type text string

func (t *text) UnmarshalJSON(raw []byte) error {
	if string(raw) != "null" {
		*t = text(strings.Trim(string(raw), `"`))
	}
	return nil
}

// How WhatsApp's server names an invited person's answer.
var inviteResponses = map[string]string{
	"GOING":       "going",
	"NOT_GOING":   "not_going",
	"MAYBE":       "maybe",
	"NO_RESPONSE": "no_answer",
	"INVITED":     "no_answer",
}

type inviteAnswer struct {
	Got *struct {
		Event *struct {
			CreatorLID  text   `json:"creator_lid"`
			Description string `json:"description"`
			Start       text   `json:"start_ts_sec"`
			End         text   `json:"end_ts_sec"`
			Name        string `json:"name"`
			Status      string `json:"status"`
			Location    *struct {
				Name        string `json:"name"`
				Address     string `json:"address"`
				Coordinates *struct {
					Latitude  text `json:"latitude"`
					Longitude text `json:"longitude"`
				} `json:"coordinates"`
			} `json:"location"`
		} `json:"privacy_aware_event"`
		Invitation *struct {
			People []struct {
				LID      text   `json:"invitee_lid"`
				Name     string `json:"guest_name"`
				Username string `json:"username"`
				Status   string `json:"rsvp_status"`
				Guests   text   `json:"extra_guest_count"`
				Updated  text   `json:"last_updated_ts_usec"`
			} `json:"invitation_list"`
			Total text `json:"total_invited_count"`
		} `json:"privacy_aware_invitation"`
	} `json:"xwa_event_get"`
}

// Unread says why an invite's guest list could not be read: "gone" (deleted, or not invited any more) or "failed".
func Unread(err error) string {
	var said *webError
	if errors.As(err, &said) && inviteGone[said.Code] {
		return "gone"
	}
	return "failed"
}

// Invited asks WhatsApp for an event this account is invited to, with everyone's answer as it is now.
func Invited(ctx context.Context, client *whatsmeow.Client, id string) (Record, error) {
	raw, err := webOf(client).ask(ctx, inviteQueryName, inviteQuery,
		map[string]any{"input": map[string]any{"event_id": id}})
	if err != nil {
		warn("an invite's guest list could not be read", err)
		return Record{}, err
	}
	r, err := parseInvited(id, raw, func(lid string) string {
		if !strings.Contains(lid, "@") {
			lid += "@" + types.HiddenUserServer
		}
		jid, err := types.ParseJID(lid)
		if err != nil {
			return ""
		}
		return Phone(ctx, client, jid)
	})
	if err != nil {
		warn("an invite's guest list could not be read", err)
	}
	return r, err
}

func parseInvited(id string, raw []byte, phone func(lid string) string) (Record, error) {
	var said inviteAnswer
	if err := json.Unmarshal(raw, &said); err != nil {
		return Record{}, err
	}
	if said.Got == nil || said.Got.Event == nil {
		return Record{}, fmt.Errorf("WhatsApp did not say the event")
	}
	e := said.Got.Event
	event := &Event{Name: e.Name, Description: e.Description, Start: whole(e.Start), End: whole(e.End), InviteID: id,
		Canceled: strings.Contains(e.Status, "CANCEL") || strings.Contains(e.Status, "DELETE")}
	if at := e.Location; at != nil && at.Name+at.Address != "" {
		event.Location = &Place{Name: firstOf(at.Name, at.Address), Address: at.Address}
		if at.Coordinates != nil {
			event.Location.Latitude, _ = strconv.ParseFloat(string(at.Coordinates.Latitude), 64)
			event.Location.Longitude, _ = strconv.ParseFloat(string(at.Coordinates.Longitude), 64)
		}
	}
	r := Record{Event: event, Answers: []Answer{}}
	if e.CreatorLID != "" {
		r.Creator = phone(string(e.CreatorLID))
	}
	if said.Got.Invitation == nil {
		return r, nil
	}
	r.Invited = true
	r.Complete = int64(len(said.Got.Invitation.People)) >= whole(said.Got.Invitation.Total)
	for _, p := range said.Got.Invitation.People {
		a := Answer{Name: firstOf(p.Name, p.Username), Response: inviteResponses[strings.ToUpper(p.Status)],
			Guests: int32(whole(p.Guests)), At: whole(p.Updated) / 1_000_000}
		if p.LID != "" {
			a.JID = phone(string(p.LID))
		}
		if a.Response == "" {
			warn("an invited person's answer is new to this bridge", fmt.Errorf("%q", p.Status))
			r.Complete = false
			continue
		}
		r.Answers = append(r.Answers, a)
	}
	return r, nil
}

func whole(s text) int64 {
	n, _ := strconv.ParseInt(string(s), 10, 64)
	return n
}

// In is the event a message is: a chat's own event, or an invite to one kept on WhatsApp's servers.
func In(msg *waE2E.Message) *Event {
	if e := FromMessage(msg.GetEventMessage()); e != nil {
		return e
	}
	m := msg.GetEventInviteMessage()
	if m == nil {
		return nil
	}
	e := &Event{
		Name:        m.GetEventTitle(),
		Description: m.GetCaption(),
		Start:       seconds(m.GetStartTime()),
		End:         seconds(m.GetEndTime()),
		Canceled: m.GetIsCanceled() || m.GetStatus() == waE2E.EventInviteMessage_CANCELED ||
			m.GetStatus() == waE2E.EventInviteMessage_DELETED,
		InviteID: m.GetEventID(),
	}
	if at := m.GetLocationName(); at != "" {
		e.Location = &Place{Name: at}
	}
	return e
}

// An invite's time may be in milliseconds, as WhatsApp's own apps allow for.
func seconds(at int64) int64 {
	if at >= 1_000_000_000_000 {
		return at / 1000
	}
	return at
}
