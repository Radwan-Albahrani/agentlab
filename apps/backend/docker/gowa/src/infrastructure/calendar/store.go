package calendar

import (
	"database/sql"
	"encoding/json"
	"path/filepath"
	"sync"

	"github.com/aldinokemal/go-whatsapp-web-multidevice/config"
	"github.com/aldinokemal/go-whatsapp-web-multidevice/pkg/sqlite"
	"github.com/sirupsen/logrus"
	"go.mau.fi/whatsmeow"
)

// A database of its own beside the bridge's, so the upstream schema is never touched.
var (
	once sync.Once
	db   *sql.DB
	path = func() string { return filepath.Join(config.PathStorages, "events.db") }
)

func warn(what string, err error) {
	logrus.Warnf("calendar: %s: %v", what, err)
}

func open() *sql.DB {
	once.Do(func() {
		got, err := sql.Open(sqlite.DriverName, sqlite.FormatChatStorageURI("file:"+path(), true, false))
		if err == nil {
			got.SetMaxOpenConns(1)
			_, err = got.Exec(`CREATE TABLE IF NOT EXISTS events (
				device TEXT, id TEXT, chat TEXT, creator TEXT, from_me INTEGER, event TEXT, complete INTEGER,
				PRIMARY KEY (device, id));
			CREATE TABLE IF NOT EXISTS answers (
				device TEXT, event_id TEXT, jid TEXT, response TEXT, guests INTEGER, at INTEGER,
				PRIMARY KEY (device, event_id, jid));`)
		}
		if err != nil {
			warn("events are not kept", err)
			return
		}
		db = got
	})
	return db
}

func exec(query string, args ...any) {
	if d := open(); d != nil {
		if _, err := d.Exec(query, args...); err != nil {
			warn("events are not kept", err)
		}
	}
}

func put(client *whatsmeow.Client, r Record) {
	if r.Event == nil || r.ID == "" {
		return
	}
	exec(`INSERT INTO events (device, id, chat, creator, from_me, event, complete) VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (device, id) DO UPDATE SET chat = excluded.chat, creator = excluded.creator,
		from_me = excluded.from_me, event = excluded.event, complete = MAX(complete, excluded.complete)`,
		device(client), r.ID, r.Chat, r.Creator, r.FromMe, encode(r.Event), r.Complete)
}

// A change to an event; one never seen is kept as it is now, its earlier answers unknown.
func change(client *whatsmeow.Client, id, chat string, e *Event) {
	exec(`INSERT INTO events (device, id, chat, creator, from_me, event, complete) VALUES (?, ?, ?, '', 0, ?, 0)
		ON CONFLICT (device, id) DO UPDATE SET event = excluded.event`, device(client), id, chat, encode(e))
}

// The latest answer of each person wins; one with no response takes the answer back.
func answer(client *whatsmeow.Client, event string, a Answer) {
	exec(`INSERT INTO answers (device, event_id, jid, response, guests, at) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (device, event_id, jid) DO UPDATE SET response = excluded.response, guests = excluded.guests,
		at = excluded.at WHERE excluded.at >= answers.at`, device(client), event, a.JID, a.Response, a.Guests, a.At)
}

// An answer that could not be read: what is kept may be incomplete.
func missed(client *whatsmeow.Client, event string) {
	exec(`UPDATE events SET complete = 0 WHERE device = ? AND id = ?`, device(client), event)
}

// Find is what is kept of an event: false when neither it nor an answer to it is.
func Find(client *whatsmeow.Client, id string) (Record, bool) {
	r := Record{ID: id, Answers: []Answer{}}
	d := open()
	if d == nil {
		return r, false
	}
	var event string
	err := d.QueryRow(`SELECT chat, creator, from_me, event, complete FROM events WHERE device = ? AND id = ?`,
		device(client), id).Scan(&r.Chat, &r.Creator, &r.FromMe, &event, &r.Complete)
	if err == nil {
		r.Event = &Event{}
		if json.Unmarshal([]byte(event), r.Event) != nil {
			r.Event = nil
		}
	} else if err != sql.ErrNoRows {
		warn("an event could not be read", err)
	}
	rows, err := d.Query(`SELECT jid, response, guests, at FROM answers WHERE device = ? AND event_id = ?
		AND response != '' ORDER BY at`, device(client), id)
	if err != nil {
		warn("answers could not be read", err)
		return r, r.Event != nil
	}
	defer rows.Close()
	for rows.Next() {
		var a Answer
		if rows.Scan(&a.JID, &a.Response, &a.Guests, &a.At) == nil {
			r.Answers = append(r.Answers, a)
		}
	}
	return r, r.Event != nil || len(r.Answers) > 0
}
