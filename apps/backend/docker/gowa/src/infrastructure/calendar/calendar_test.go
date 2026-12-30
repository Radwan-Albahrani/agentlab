package calendar

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/aldinokemal/go-whatsapp-web-multidevice/pkg/sqlite"
	"github.com/stretchr/testify/require"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waAdv"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestEventsAndAnswers(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	path = func() string { return filepath.Join(dir, "events.db") }
	uri := sqlite.FormatChatStorageURI("file:"+filepath.Join(dir, "wa.db"), true, true)
	box, err := sqlstore.New(ctx, sqlite.DriverName, uri, nil)
	require.NoError(t, err)
	own := types.NewADJID("10000000001", 0, 1)
	dev := box.NewDevice()
	dev.ID = &own
	dev.Account = &waAdv.ADVSignedDeviceIdentity{Details: []byte{1}, AccountSignatureKey: make([]byte, 32),
		AccountSignature: make([]byte, 64), DeviceSignature: make([]byte, 64)}
	require.NoError(t, box.PutDevice(ctx, dev))
	client := whatsmeow.NewClient(dev, nil)
	group := types.NewJID("120000000000000001", types.GroupServer)
	maker := types.NewJID("10000000002", types.DefaultUserServer)
	guest := types.NewJID("10000000003", types.DefaultUserServer)
	secret := make([]byte, 32)
	require.NoError(t, dev.MsgSecrets.PutMessageSecret(ctx, group, maker, "EV1", secret))

	info := func(sender types.JID, id string) types.MessageInfo {
		return types.MessageInfo{MessageSource: types.MessageSource{Chat: group, Sender: sender, IsGroup: true},
			ID: id, Timestamp: time.Unix(1900000000, 0)}
	}
	offset := int64(3600)
	made := Event{Name: "Board games", Start: 1900000000, End: 1900003600, Reminder: &offset,
		Location: &Place{Name: "Sam's", Latitude: 1.5, Longitude: 2.5}}
	require.Equal(t, &made, FromMessage(made.Message()))
	got := Capture(ctx, client, &events.Message{Info: info(maker, "EV1"),
		Message: &waE2E.Message{EventMessage: made.Message()}})
	require.Equal(t, "EV1", got.EventID)

	key := &waCommon.MessageKey{RemoteJID: proto.String(group.String()), FromMe: proto.Bool(false),
		ID: proto.String("EV1"), Participant: proto.String(maker.String())}
	answerBy := func(who types.JID, response waE2E.EventResponseMessage_EventResponseType, at int64) {
		plain, err := proto.Marshal(&waE2E.EventResponseMessage{Response: &response, TimestampMS: &at,
			ExtraGuestCount: proto.Int32(1)})
		require.NoError(t, err)
		payload, iv, err := client.DangerousInternals().EncryptMsgSecret(
			ctx, who, group, maker, "EV1", whatsmeow.EncSecretEventResponse, plain)
		require.NoError(t, err)
		Capture(ctx, client, &events.Message{Info: info(who, "A"), Message: &waE2E.Message{
			EncEventResponseMessage: &waE2E.EncEventResponseMessage{
				EventCreationMessageKey: key, EncPayload: payload, EncIV: iv}}})
	}
	answerBy(guest, waE2E.EventResponseMessage_MAYBE, 1)
	answerBy(guest, waE2E.EventResponseMessage_GOING, 3)
	answerBy(guest, waE2E.EventResponseMessage_NOT_GOING, 2) // older than what is kept: ignored

	moved := made
	moved.Start, moved.End, moved.Canceled = 1900007200, 0, true
	plain, err := proto.Marshal(&waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Key: key, Type: waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
		EditedMessage: &waE2E.Message{EventMessage: moved.Message()}}})
	require.NoError(t, err)
	payload, iv, err := client.DangerousInternals().EncryptMsgSecret(
		ctx, maker, group, maker, "EV1", whatsmeow.EncSecretEventEdit, plain)
	require.NoError(t, err)
	Capture(ctx, client, &events.Message{Info: info(maker, "E"), Message: &waE2E.Message{
		SecretEncryptedMessage: &waE2E.SecretEncryptedMessage{TargetMessageKey: key, EncPayload: payload, EncIV: iv,
			SecretEncType: waE2E.SecretEncryptedMessage_EVENT_EDIT.Enum()}}})

	record, ok := Find(client, "EV1")
	require.True(t, ok)
	require.True(t, record.Complete)
	require.Equal(t, maker.String(), record.Creator)
	require.Equal(t, &moved, record.Event)
	require.Equal(t, []Answer{{JID: guest.String(), Response: "going", Guests: 1, At: 3}}, record.Answers)

	// an event the phone sends from its history comes with the answers already read
	CaptureHistory(ctx, client, group, &waWeb.WebMessageInfo{
		Key:     &waCommon.MessageKey{ID: proto.String("EV2"), Participant: proto.String(maker.String())},
		Message: &waE2E.Message{EventMessage: made.Message()},
		EventResponses: []*waWeb.EventResponse{{
			EventResponseMessageKey: &waCommon.MessageKey{Participant: proto.String(guest.String())},
			TimestampMS:             proto.Int64(5),
			EventResponseMessage:    &waE2E.EventResponseMessage{Response: waE2E.EventResponseMessage_MAYBE.Enum()},
		}},
	})
	record, ok = Find(client, "EV2")
	require.True(t, ok)
	require.Equal(t, []Answer{{JID: guest.String(), Response: "maybe", At: 5}}, record.Answers)

	// one the phone sends again says no answers: some may be missing
	again := &waWeb.WebMessageInfo{
		Key:     &waCommon.MessageKey{ID: proto.String("EV3"), Participant: proto.String(maker.String())},
		Message: &waE2E.Message{EventMessage: made.Message()},
	}
	Capture(ctx, client, &events.Message{Info: info(maker, "EV3"), Message: again.Message, SourceWebMsg: again})
	record, ok = Find(client, "EV3")
	require.True(t, ok)
	require.Equal(t, "Board games", record.Event.Name)
	require.False(t, record.Complete)

	// an invite says what and when; who is coming is asked of WhatsApp's server
	invite := &waE2E.Message{EventInviteMessage: &waE2E.EventInviteMessage{EventID: proto.String("77"), EventTitle: proto.String("Dinner"),
		StartTime: proto.Int64(1900000000000), LocationName: proto.String("Noah's")}}
	Capture(ctx, client, &events.Message{Info: info(maker, "EV4"), Message: invite})
	record, ok = Find(client, "EV4")
	require.True(t, ok)
	require.False(t, record.Complete)
	require.Equal(t, &Event{Name: "Dinner", Start: 1900000000, Location: &Place{Name: "Noah's"}, InviteID: "77"}, record.Event)
	got77, err := parseInvited("77", []byte(`{"xwa_event_get": {
		"privacy_aware_event": {"name": "Dinner", "start_ts_sec": "1900000000", "end_ts_sec": 1900003600, "creator_lid": "1", "status": "ACTIVE",
			"location": {"name": "Noah's", "coordinates": {"latitude": "1.5", "longitude": 2.5}}},
		"privacy_aware_invitation": {"total_invited_count": 3, "invitation_list": [
			{"invitee_lid": "1", "rsvp_status": "GOING", "extra_guest_count": 2, "last_updated_ts_usec": "1800000000000000"},
			{"invitee_lid": "2", "rsvp_status": "NO_RESPONSE"},
			{"guest_name": "Sara", "rsvp_status": "NOT_GOING", "extra_guest_count": null}]}}}`), func(lid string) string { return "p" + lid })
	require.NoError(t, err)
	require.Equal(t, Record{Creator: "p1", Complete: true, Invited: true, Answers: []Answer{{JID: "p1", Response: "going", Guests: 2, At: 1800000000},
		{JID: "p2", Response: "no_answer"}, {Name: "Sara", Response: "not_going"}}, Event: &Event{Name: "Dinner",
		Start: 1900000000, End: 1900003600, Location: &Place{Name: "Noah's", Latitude: 1.5, Longitude: 2.5}, InviteID: "77"}}, got77)

	id, quoted := Quoted(&waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
		ContextInfo: &waE2E.ContextInfo{StanzaID: proto.String("EV2"),
			QuotedMessage: &waE2E.Message{EventMessage: made.Message()}}}})
	require.Equal(t, "EV2", id)
	require.Equal(t, "Board games", quoted.Name)

	_, ok = Find(client, "none")
	require.False(t, ok)
}
