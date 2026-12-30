package calendar

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"go.mau.fi/libsignal/ecc"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/util/keys"
)

func TestWebSession(t *testing.T) {
	key := keys.NewKeyPair()
	session, signIns, current := "", 0, "111"
	mux := http.NewServeMux()
	server := httptest.NewServer(mux)
	defer server.Close()
	say := func(rw http.ResponseWriter, payload string) { fmt.Fprintf(rw, `for (;;);{"payload":%s}`, payload) }

	mux.HandleFunc("/", func(rw http.ResponseWriter, r *http.Request) {
		fmt.Fprint(rw, `["LSD",[],{"token":"page"},1] {"client_revision":7,"hsi":"9"}`)
	})
	mux.HandleFunc("/auth/noise/challenge/", func(rw http.ResponseWriter, r *http.Request) {
		pub, err := base64.RawURLEncoding.DecodeString(r.FormValue("public_key"))
		require.NoError(t, err)
		require.Len(t, pub, 32)
		require.Equal(t, "15:3@lid", r.FormValue("jid"))
		require.Equal(t, "page", r.FormValue("lsd"))
		say(rw, `{"status":"success","challenge":"prove"}`)
	})
	mux.HandleFunc("/auth/noise/token/", func(rw http.ResponseWriter, r *http.Request) {
		raw, err := base64.RawURLEncoding.DecodeString(r.FormValue("signature"))
		require.NoError(t, err)
		if !ecc.VerifySignature(ecc.NewDjbECPublicKey(*key.Pub), []byte("WA:CLIENT:ASSERT:v1prove"), [64]byte(raw)) {
			say(rw, `{"status":"error","error":"authentication_failed"}`)
			return
		}
		signIns++
		session = fmt.Sprint("s", signIns)
		http.SetCookie(rw, &http.Cookie{Name: "s", Value: session, Path: "/"})
		say(rw, `{"status":"success"}`)
	})
	mux.HandleFunc("/graphql/", func(rw http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie("s")
		switch {
		case err != nil || cookie.Value != session:
			say(rw, `{"errors":[{"message":"Unauthorized logged out query.","code":1675002}]}`)
		case r.FormValue("doc_id") != current:
			say(rw, `{"errors":[{"message":"The GraphQL document with ID 1 was not found."}]}`)
		case strings.Contains(r.FormValue("variables"), "gone"):
			say(rw, `{"errors":[{"message":"no","code":5049008}]}`)
		default:
			say(rw, `{"data":{"ok":true}}`)
		}
	})
	mux.HandleFunc("/ajax/bootloader-endpoint/", func(rw http.ResponseWriter, r *http.Request) {
		at := strings.ReplaceAll(server.URL, "/", `\/`)
		fmt.Fprintf(rw, `for (;;);{"a":"%s\/one.js","b":"%s\/two.js?x=1","c":"https:\/\/elsewhere.invalid\/three.js"}`, at, at)
	})
	mux.HandleFunc("/one.js", func(rw http.ResponseWriter, r *http.Request) {
		fmt.Fprint(rw, `params:{id:"333",metadata:{},name:"OtherQuery",`)
	})
	mux.HandleFunc("/two.js", func(rw http.ResponseWriter, r *http.Request) {
		fmt.Fprint(rw, `params:{id:"222",metadata:{},name:"EventQuery",operationKind:"query"`)
	})

	ctx := context.Background()
	device := types.JID{User: "15", Device: 3, Server: types.HiddenUserServer}
	w := newWeb(server.URL, server.URL, device, key)
	ask := func(what string) (string, error) {
		data, err := w.ask(ctx, "EventQuery", "111", map[string]string{"event": what})
		return string(data), err
	}

	data, err := ask("dinner")
	require.NoError(t, err)
	require.Equal(t, `{"ok":true}`, data)
	_, err = ask("dinner")
	require.NoError(t, err)
	require.Equal(t, 1, signIns) // one session is used again

	session = "ended"
	_, err = ask("dinner")
	require.NoError(t, err)
	require.Equal(t, 2, signIns)

	current = "222" // WhatsApp replaced the query: its number is found by name, and kept
	_, err = ask("dinner")
	require.NoError(t, err)
	require.Equal(t, "222", w.now["EventQuery"])

	_, err = ask("gone")
	require.Equal(t, "gone", Unread(err))

	current = "444" // not in the code yet: said, not guessed
	_, err = ask("dinner")
	require.ErrorContains(t, err, "new number")
	require.Equal(t, "failed", Unread(err))

	_, err = newWeb(server.URL, server.URL, device, keys.NewKeyPair()).ask(ctx, "EventQuery", "111", nil)
	require.ErrorContains(t, err, "authentication_failed")
}
