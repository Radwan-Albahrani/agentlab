package calendar

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"go.mau.fi/libsignal/ecc"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/util/keys"
)

// WhatsApp Web's own server, which keeps the events people are invited to. A linked device signs in there the way
// WhatsApp Web does (WAWebCanonicalNoiseAuthClient): it signs a challenge with the key it was linked with. The session
// is kept in memory only.
const (
	webHome = "https://web.whatsapp.com"
	webCode = "https://static.whatsapp.net/" // where its code is served from
)

const browser = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"

// What WhatsApp's server says to a session it does not know (any more).
const codeSignedOut = 1675002

type webError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Summary string `json:"summary"`
}

func (e *webError) unknownQuery() bool {
	return strings.Contains(e.Message, "GraphQL document") && strings.Contains(e.Message, "not found")
}

func (e *webError) Error() string {
	return strings.TrimSpace(fmt.Sprintf("WhatsApp answered %d %s %s", e.Code, e.Message, e.Summary))
}

type web struct {
	mu     sync.Mutex
	home   string
	code   string
	device types.JID
	key    *keys.KeyPair
	http   *http.Client
	form   url.Values        // what WhatsApp Web's page puts in every request; nil until signed in
	now    map[string]string // the numbers looked up for queries WhatsApp replaced, by name
}

var (
	websMu sync.Mutex
	webs   = map[types.JID]*web{}
)

// webOf is a linked device's session; a device linked anew has a new key and starts over.
func webOf(client *whatsmeow.Client) *web {
	device, key := client.Store.GetLID(), client.Store.NoiseKey
	websMu.Lock()
	defer websMu.Unlock()
	w := webs[device]
	if w == nil || w.key != key {
		w = newWeb(webHome, webCode, device, key)
		webs[device] = w
	}
	return w
}

func newWeb(home, code string, device types.JID, key *keys.KeyPair) *web {
	return &web{home: home, code: code, device: device, key: key, now: map[string]string{}}
}

var pageValues = map[string]*regexp.Regexp{
	"lsd":         regexp.MustCompile(`\["LSD",\[\],\{"token":"([^"]+)"`),
	"__rev":       regexp.MustCompile(`"client_revision":(\d+)`),
	"__hs":        regexp.MustCompile(`"haste_session":"([^"]+)"`),
	"__hsi":       regexp.MustCompile(`"hsi":"(\d+)"`),
	"__comet_req": regexp.MustCompile(`"comet_env":(\d+)`),
	"__spin_r":    regexp.MustCompile(`"__spin_r":(\d+)`),
	"__spin_b":    regexp.MustCompile(`"__spin_b":"([^"]+)"`),
	"__spin_t":    regexp.MustCompile(`"__spin_t":(\d+)`),
}

func (w *web) signIn(ctx context.Context) error {
	w.form = nil
	if w.device.IsEmpty() || w.device.Device == 0 || w.key == nil {
		return fmt.Errorf("this device is not linked yet")
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		return err
	}
	w.http = &http.Client{Jar: jar, Timeout: 20 * time.Second}
	page, err := w.get(ctx, w.home+"/", map[string]string{"Accept": "text/html", "Sec-Fetch-Dest": "document",
		"Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none"})
	if err != nil {
		return err
	}
	form := url.Values{"__user": {"0"}, "__a": {"1"}, "__req": {"1"}, "dpr": {"1"}, "__ccg": {"UNKNOWN"}}
	for name, at := range pageValues {
		if m := at.FindSubmatch(page); m != nil {
			form.Set(name, string(m[1]))
		}
	}
	if form.Get("lsd") == "" {
		return fmt.Errorf("WhatsApp Web's page is not as expected")
	}
	var asked struct {
		Challenge string `json:"challenge"`
	}
	err = w.auth(ctx, form, "challenge", url.Values{"jid": {w.device.String()},
		"public_key": {base64.RawURLEncoding.EncodeToString(w.key.Pub[:])}}, &asked)
	if err != nil {
		return err
	}
	if asked.Challenge == "" {
		return fmt.Errorf("WhatsApp Web asked for no proof")
	}
	proof := ecc.CalculateSignature(ecc.NewDjbECPrivateKey(*w.key.Priv), []byte("WA:CLIENT:ASSERT:v1"+asked.Challenge))
	err = w.auth(ctx, form, "token", url.Values{"challenge": {asked.Challenge},
		"signature": {base64.RawURLEncoding.EncodeToString(proof[:])}}, nil)
	if err != nil {
		return err
	}
	w.form = form
	return nil
}

func (w *web) auth(ctx context.Context, form url.Values, step string, values url.Values, into any) error {
	raw, err := w.post(ctx, "/auth/noise/"+step+"/", form, values)
	if err != nil {
		return fmt.Errorf("signing in to WhatsApp Web (%s): %w", step, err)
	}
	var said struct {
		Payload json.RawMessage `json:"payload"`
	}
	var how struct {
		Status string `json:"status"`
		Error  string `json:"error"`
	}
	if json.Unmarshal(raw, &said) != nil || json.Unmarshal(said.Payload, &how) != nil || how.Status != "success" {
		return fmt.Errorf("signing in to WhatsApp Web (%s): %s", step, firstOf(how.Error, "no clear answer"))
	}
	if into == nil {
		return nil
	}
	return json.Unmarshal(said.Payload, into)
}

// ask runs one of WhatsApp Web's own queries, signing in first when there is no session or it ended, and looking its
// number up by name when WhatsApp replaced it.
func (w *web) ask(ctx context.Context, name, number string, variables any) (json.RawMessage, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if found := w.now[name]; found != "" {
		number = found
	}
	data, err := w.signed(ctx, number, variables)
	if said, ok := err.(*webError); !ok || !said.unknownQuery() {
		return data, err
	}
	found, err := w.numberOf(ctx, name)
	if err != nil {
		return nil, fmt.Errorf("WhatsApp replaced its query %s: %w", name, err)
	}
	if found == number {
		return nil, fmt.Errorf("WhatsApp replaced its query %s, and its code does not say the new number yet", name)
	}
	w.now[name] = found
	return w.signed(ctx, found, variables)
}

func (w *web) signed(ctx context.Context, query string, variables any) (json.RawMessage, error) {
	fresh := w.form == nil
	if fresh {
		if err := w.signIn(ctx); err != nil {
			return nil, err
		}
	}
	data, err := w.query(ctx, query, variables)
	if said, ok := err.(*webError); ok && said.Code == codeSignedOut && !fresh {
		if err := w.signIn(ctx); err != nil {
			return nil, err
		}
		return w.query(ctx, query, variables)
	}
	return data, err
}

func (w *web) query(ctx context.Context, query string, variables any) (json.RawMessage, error) {
	input, err := json.Marshal(variables)
	if err != nil {
		return nil, err
	}
	raw, err := w.post(ctx, "/graphql/", w.form, url.Values{"doc_id": {query}, "variables": {string(input)}, "locale": {"en_US"}})
	if err != nil {
		return nil, err
	}
	type answer struct {
		Data   json.RawMessage `json:"data"`
		Errors []webError      `json:"errors"`
		Error  json.RawMessage `json:"error"`
	}
	var said struct {
		answer
		Payload *answer `json:"payload"`
	}
	if err := json.Unmarshal(raw, &said); err != nil {
		return nil, fmt.Errorf("WhatsApp Web's answer could not be read: %w", err)
	}
	a := said.answer
	if said.Payload != nil {
		a = *said.Payload
	}
	if len(a.Errors) > 0 {
		return nil, &a.Errors[0]
	}
	if len(a.Data) == 0 {
		return nil, fmt.Errorf("WhatsApp Web answered without data %s", a.Error)
	}
	return a.Data, nil
}

func (w *web) post(ctx context.Context, path string, form, values url.Values) ([]byte, error) {
	all := url.Values{}
	for _, from := range []url.Values{form, values} {
		for name, v := range from {
			all[name] = v
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, w.home+path, strings.NewReader(all.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("X-FB-LSD", form.Get("lsd"))
	req.Header.Set("Origin", w.home)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	return w.do(req)
}

func (w *web) get(ctx context.Context, at string, headers map[string]string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, at, nil)
	if err != nil {
		return nil, err
	}
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	return w.do(req)
}

func (w *web) do(req *http.Request) ([]byte, error) {
	req.Header.Set("User-Agent", browser)
	req.Header.Set("Accept-Language", "en-US,en;q=0.9")
	if req.URL.Path != "/" {
		req.Header.Set("Referer", w.home+"/")
	}
	res, err := w.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("WhatsApp Web answered HTTP %d", res.StatusCode)
	}
	return []byte(strings.TrimPrefix(string(raw), "for (;;);")), nil
}

// The parts of WhatsApp Web that bring its event code with them.
const eventParts = "WAWebSharableEventNotificationPersistence,WAWebSharableEventStoredDataJob,WAWebSharableEventPageLoadable"

var codeFile = regexp.MustCompile(`https?:\\?/\\?/[^"\s]+?\.js[^"\s]*`)

// numberOf reads the number a query has now from WhatsApp Web's own code, which names it.
func (w *web) numberOf(ctx context.Context, name string) (string, error) {
	ctx, stop := context.WithTimeout(ctx, time.Minute)
	defer stop()
	ask := url.Values{"modules": {eventParts}}
	for key, v := range w.form {
		if key != "lsd" {
			ask[key] = v
		}
	}
	list, err := w.get(ctx, w.home+"/ajax/bootloader-endpoint/?"+ask.Encode(), nil)
	if err != nil {
		return "", err
	}
	files := make(chan string)
	found := make(chan string, 1)
	number := regexp.MustCompile(`params:\{id:"(\d+)",metadata:\{[^}]*\},name:"` + regexp.QuoteMeta(name) + `"`)
	var readers sync.WaitGroup
	for range 6 {
		readers.Go(func() {
			for file := range files {
				code, err := w.get(ctx, file, nil)
				if err != nil {
					continue
				}
				if m := number.FindSubmatch(code); m != nil {
					select {
					case found <- string(m[1]):
						stop()
					default:
					}
				}
			}
		})
	}
	seen := map[string]bool{}
	for _, file := range codeFile.FindAllString(string(list), -1) {
		file = strings.ReplaceAll(file, `\/`, "/")
		if strings.HasPrefix(file, w.code) && !seen[file] && ctx.Err() == nil {
			seen[file] = true
			files <- file
		}
	}
	close(files)
	readers.Wait()
	select {
	case n := <-found:
		return n, nil
	default:
		return "", fmt.Errorf("its new number is not in WhatsApp Web's code (%d files read)", len(seen))
	}
}
