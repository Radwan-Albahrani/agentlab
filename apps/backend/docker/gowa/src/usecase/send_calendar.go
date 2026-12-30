package usecase

import (
	"context"

	pkgError "github.com/aldinokemal/go-whatsapp-web-multidevice/pkg/error"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
)

// SendStored sends a message the way every other send goes: paced, kept in chat storage, told to the webhooks.
func (service *serviceSend) SendStored(ctx context.Context, client *whatsmeow.Client, to types.JID,
	msg *waE2E.Message, content string) (whatsmeow.SendResponse, error) {
	return service.wrapSendMessage(ctx, client, to, msg, content)
}

// SendStored is the same send under the scheduler, which only holds back what is asked for later.
func (s *scheduledSendService) SendStored(ctx context.Context, client *whatsmeow.Client, to types.JID,
	msg *waE2E.Message, content string) (whatsmeow.SendResponse, error) {
	base, ok := s.base.(*serviceSend)
	if !ok {
		return whatsmeow.SendResponse{}, pkgError.InternalServerError("events cannot be sent by this bridge")
	}
	return base.SendStored(ctx, client, to, msg, content)
}
