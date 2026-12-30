package rest

import (
	"context"
	"crypto/rand"
	"strings"
	"time"

	"github.com/aldinokemal/go-whatsapp-web-multidevice/infrastructure/calendar"
	"github.com/aldinokemal/go-whatsapp-web-multidevice/infrastructure/whatsapp"
	pkgError "github.com/aldinokemal/go-whatsapp-web-multidevice/pkg/error"
	"github.com/aldinokemal/go-whatsapp-web-multidevice/pkg/utils"
	"github.com/gofiber/fiber/v3"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

// an interface: this package may not import usecase, whose tests import it
type storedSender interface {
	SendStored(context.Context, *whatsmeow.Client, types.JID, *waE2E.Message, string) (whatsmeow.SendResponse, error)
}

type eventRequest struct {
	Phone string `json:"phone"`
	calendar.Event
}

type eventHistoryRequest struct {
	Phone      string `json:"phone"`
	AnchorID   string `json:"anchor_id"`
	AnchorTime int64  `json:"anchor_time"`
	AnchorMine bool   `json:"anchor_from_me"`
	Creator    string `json:"creator"` // who sent the event, when known
}

// The routes of WhatsApp's events: send one, change or cancel one, read one, and ask the phone for one's history.
func (controller *Send) initEvents(app fiber.Router) {
	app.Post("/send/event", controller.SendEvent)
	app.Post("/message/:message_id/event", controller.ChangeEvent)
	app.Get("/event/:message_id", controller.GetEvent)
	app.Post("/event/:message_id/history", controller.EventHistory)
}

func eventClient(c fiber.Ctx, phone string) (context.Context, *whatsmeow.Client, types.JID) {
	ctx := c.Context() // the device middleware bound the request's device to it
	client := whatsapp.ClientFromContext(ctx)
	if client == nil {
		utils.PanicIfNeeded(pkgError.ErrWaCLI)
	}
	utils.SanitizePhone(&phone)
	to, err := utils.ValidateJidWithLogin(client, phone)
	utils.PanicIfNeeded(err)
	return ctx, client, to
}

func checkEvent(e calendar.Event) {
	switch {
	case strings.TrimSpace(e.Name) == "":
		utils.PanicIfNeeded(pkgError.ValidationError("name: cannot be blank."))
	case e.Start <= 0:
		utils.PanicIfNeeded(pkgError.ValidationError("start_time must be a unix timestamp in seconds"))
	case e.End != 0 && e.End <= e.Start:
		utils.PanicIfNeeded(pkgError.ValidationError("end_time must be after start_time"))
	}
}

func eventSuccess(c fiber.Ctx, message string, results any) error {
	return c.JSON(utils.ResponseData{Status: 200, Code: "SUCCESS", Message: message, Results: results})
}

// SendEvent sends a new event.
func (controller *Send) SendEvent(c fiber.Ctx) error {
	var request eventRequest
	utils.PanicIfNeeded(c.Bind().Body(&request))
	checkEvent(request.Event)
	request.Canceled = false
	ctx, client, to := eventClient(c, request.Phone)
	// answers are encrypted with the event's own secret, as poll votes are
	secret := make([]byte, 32)
	_, err := rand.Read(secret)
	utils.PanicIfNeeded(err)
	msg := &waE2E.Message{
		EventMessage:       request.Message(),
		MessageContextInfo: &waE2E.MessageContextInfo{MessageSecret: secret},
	}
	sender, ok := controller.Service.(storedSender)
	if !ok {
		utils.PanicIfNeeded(pkgError.InternalServerError("events cannot be sent by this bridge"))
	}
	sent, err := sender.SendStored(ctx, client, to, msg, "📅 Event: "+request.Name)
	utils.PanicIfNeeded(err)
	calendar.Sent(ctx, client, to, sent.ID, request.Event)
	return eventSuccess(c, "Event sent", map[string]string{"message_id": sent.ID, "status": "Event sent"})
}

// ChangeEvent changes or cancels an event this account sent: the whole event again, encrypted with its secret.
func (controller *Send) ChangeEvent(c fiber.Ctx) error {
	var request eventRequest
	utils.PanicIfNeeded(c.Bind().Body(&request))
	checkEvent(request.Event)
	id := c.Params("message_id")
	ctx, client, to := eventClient(c, request.Phone)
	secret, sender, err := client.Store.MsgSecrets.GetMessageSecret(ctx, to, client.Store.GetLID(), id)
	utils.PanicIfNeeded(err)
	if secret == nil || (sender.User != client.Store.GetLID().User && sender.User != client.Store.GetJID().User) {
		utils.PanicIfNeeded(pkgError.ValidationError("only an event this account sent can be changed"))
	}
	key := client.BuildMessageKey(to, types.EmptyJID, id)
	plain, err := proto.Marshal(&waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Key:           key,
		Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
		TimestampMS:   proto.Int64(time.Now().UnixMilli()),
		EditedMessage: &waE2E.Message{EventMessage: request.Message()},
	}})
	utils.PanicIfNeeded(err)
	payload, iv, err := client.DangerousInternals().EncryptMsgSecret(
		ctx, sender.ToNonAD(), to, sender, id, whatsmeow.EncSecretEventEdit, plain)
	utils.PanicIfNeeded(err)
	msg := &waE2E.Message{SecretEncryptedMessage: &waE2E.SecretEncryptedMessage{
		TargetMessageKey: key,
		EncPayload:       payload,
		EncIV:            iv,
		SecretEncType:    waE2E.SecretEncryptedMessage_EVENT_EDIT.Enum(),
	}}
	_, err = client.SendMessage(ctx, to, msg)
	utils.PanicIfNeeded(err)
	calendar.Changed(ctx, client, to, id, request.Event)
	return eventSuccess(c, "Event changed", map[string]string{"message_id": id, "status": "Event changed"})
}

// GetEvent is an event with its answers, and a group's members.
func (controller *Send) GetEvent(c fiber.Ctx) error {
	ctx, client, to := eventClient(c, c.Query("phone"))
	record, ok := calendar.Find(client, c.Params("message_id"))
	invite := c.Query("invite") // the reply to it may say its id before the bridge has kept it
	if invite == "" && record.Event != nil {
		invite = record.Event.InviteID
	}
	if invite != "" {
		now, err := calendar.Invited(ctx, client, invite)
		if err != nil {
			now = calendar.Record{Event: record.Event, Answers: []calendar.Answer{}, Unread: calendar.Unread(err)}
		}
		return eventSuccess(c, "Event", now)
	}
	if !ok || (record.Chat != "" && record.Chat != calendar.Phone(ctx, client, to)) {
		return c.Status(fiber.StatusNotFound).JSON(utils.ResponseData{Status: 404, Code: "NOT_FOUND",
			Message: "no such event is kept"})
	}
	if to.Server == types.GroupServer {
		if group, err := client.GetGroupInfo(ctx, to); err == nil {
			for _, p := range group.Participants {
				record.Members = append(record.Members, calendar.Phone(ctx, client, p.JID))
			}
		}
	}
	return eventSuccess(c, "Event", record)
}

// EventHistory asks the phone for the event itself, and for the messages before one that is known: whichever it answers
// carries the event with its answers.
func (controller *Send) EventHistory(c fiber.Ctx) error {
	var request eventHistoryRequest
	utils.PanicIfNeeded(c.Bind().Body(&request))
	ctx, client, to := eventClient(c, request.Phone)
	if request.AnchorID == "" || request.AnchorTime <= 0 {
		utils.PanicIfNeeded(pkgError.ValidationError("anchor_id and anchor_time are required"))
	}
	anchor := &types.MessageInfo{
		MessageSource: types.MessageSource{Chat: to, IsFromMe: request.AnchorMine},
		ID:            request.AnchorID,
		Timestamp:     time.Unix(request.AnchorTime, 0),
	}
	if creator, err := types.ParseJID(request.Creator); err == nil && creator.User != "" {
		again := client.BuildUnavailableMessageRequest(to, creator.ToNonAD(), c.Params("message_id"))
		_, err = client.SendPeerMessage(ctx, again)
		utils.PanicIfNeeded(err)
	}
	_, err := client.SendPeerMessage(ctx, client.BuildHistorySyncRequest(anchor, 50))
	utils.PanicIfNeeded(err)
	return eventSuccess(c, "History requested", map[string]string{"status": "requested"})
}
