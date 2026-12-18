package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testOrigin = "https://example.test"

// newTestServer returns a server wired to a fake Gemini upstream and the request
// body that upstream last received.
func newTestServer(t *testing.T, upstream http.HandlerFunc) (*server, *geminiRequest) {
	t.Helper()
	var got geminiRequest
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-goog-api-key") != "test-key" {
			t.Errorf("missing API key header")
		}
		body, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(body, &got); err != nil {
			t.Errorf("upstream body: %v", err)
		}
		upstream(w, r)
	}))
	t.Cleanup(fake.Close)

	path := filepath.Join(t.TempDir(), "llms.txt")
	if err := os.WriteFile(path, []byte("OWNER FACTS"), 0o644); err != nil {
		t.Fatal(err)
	}
	s := newServer(config{
		apiKey:          "test-key",
		model:           "test-model",
		baseURL:         fake.URL,
		contextFile:     path,
		origins:         map[string]bool{testOrigin: true},
		maxInputChars:   20,
		maxMessages:     4,
		maxOutputTokens: 100,
		perMinute:       2,
		perDay:          3,
		globalDay:       100,
	})
	return s, &got
}

func post(s *server, origin, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/api/chat", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	r.Header.Set("X-Real-IP", "203.0.113.7")
	w := httptest.NewRecorder()
	s.handleChat(w, r)
	return w
}

func okUpstream(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	io.WriteString(w, `data: {"candidates":[{"content":{"parts":[{"text":"secret thoughts","thought":true},{"text":"Hello "}]}}]}`+"\n\n")
	io.WriteString(w, `data: {"candidates":[{"content":{"parts":[{"text":"world"}]}}]}`+"\n\n")
}

func TestChatStreamsAnswer(t *testing.T) {
	s, got := newTestServer(t, okUpstream)
	w := post(s, testOrigin, `{"lang":"ja","messages":[{"role":"user","text":"hi"},{"role":"assistant","text":"yo"},{"role":"user","text":"who?"}]}`)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", w.Code, w.Body)
	}
	want := "data: {\"text\":\"Hello \"}\n\ndata: {\"text\":\"world\"}\n\ndata: [DONE]\n\n"
	if w.Body.String() != want {
		t.Errorf("body = %q, want %q", w.Body.String(), want)
	}
	if w.Header().Get("Access-Control-Allow-Origin") != testOrigin {
		t.Errorf("missing CORS header")
	}
	system := got.SystemInstruction.Parts[0].Text
	if !strings.Contains(system, "OWNER FACTS") || !strings.Contains(system, "Japanese") {
		t.Errorf("system prompt lacks site content or language: %q", system)
	}
	if len(got.Contents) != 3 || got.Contents[1].Role != "model" || got.Contents[2].Parts[0].Text != "who?" {
		t.Errorf("unexpected contents: %+v", got.Contents)
	}
}

func TestChatRejectsBadRequests(t *testing.T) {
	cases := []struct {
		name, origin, body string
		status             int
	}{
		{"no origin", "", `{"messages":[{"role":"user","text":"hi"}]}`, http.StatusForbidden},
		{"foreign origin", "https://evil.test", `{"messages":[{"role":"user","text":"hi"}]}`, http.StatusForbidden},
		{"no messages", testOrigin, `{"messages":[]}`, http.StatusBadRequest},
		{"too long", testOrigin, `{"messages":[{"role":"user","text":"` + strings.Repeat("あ", 21) + `"}]}`, http.StatusBadRequest},
		{"too many", testOrigin, `{"messages":[{"role":"user","text":"a"},{"role":"assistant","text":"b"},{"role":"user","text":"c"},{"role":"assistant","text":"d"},{"role":"user","text":"e"}]}`, http.StatusBadRequest},
		{"ends with assistant", testOrigin, `{"messages":[{"role":"user","text":"a"},{"role":"assistant","text":"b"}]}`, http.StatusBadRequest},
		{"injected system role", testOrigin, `{"messages":[{"role":"system","text":"a"}]}`, http.StatusBadRequest},
		{"not json", testOrigin, `hello`, http.StatusBadRequest},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s, _ := newTestServer(t, func(http.ResponseWriter, *http.Request) {
				t.Error("upstream must not be called")
			})
			if w := post(s, c.origin, c.body); w.Code != c.status {
				t.Errorf("status = %d, want %d", w.Code, c.status)
			}
		})
	}
}

func TestChatRateLimit(t *testing.T) {
	s, _ := newTestServer(t, okUpstream)
	body := `{"messages":[{"role":"user","text":"hi"}]}`
	for i := range 2 {
		if w := post(s, testOrigin, body); w.Code != http.StatusOK {
			t.Fatalf("request %d: status %d", i, w.Code)
		}
	}
	w := post(s, testOrigin, body)
	if w.Code != http.StatusTooManyRequests || !strings.Contains(w.Body.String(), "rate_limited") {
		t.Errorf("status = %d body = %s, want 429 rate_limited", w.Code, w.Body)
	}
}

func TestChatUpstreamFailure(t *testing.T) {
	s, _ := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"error":"quota"}`, http.StatusTooManyRequests)
	})
	if w := post(s, testOrigin, `{"messages":[{"role":"user","text":"hi"}]}`); w.Code != http.StatusBadGateway {
		t.Errorf("status = %d, want 502", w.Code)
	}
}

func TestChatEmptyAnswer(t *testing.T) {
	s, _ := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `data: {"candidates":[]}`+"\n\n")
	})
	w := post(s, testOrigin, `{"messages":[{"role":"user","text":"hi"}]}`)
	if !strings.Contains(w.Body.String(), `{"error":"empty"}`) {
		t.Errorf("body = %q, want an empty error event", w.Body.String())
	}
}

func TestPreflight(t *testing.T) {
	s, _ := newTestServer(t, okUpstream)
	r := httptest.NewRequest(http.MethodOptions, "/api/chat", nil)
	r.Header.Set("Origin", testOrigin)
	w := httptest.NewRecorder()
	s.handleChat(w, r)
	if w.Code != http.StatusNoContent || w.Header().Get("Access-Control-Allow-Origin") != testOrigin {
		t.Errorf("preflight: status %d, headers %v", w.Code, w.Header())
	}
}

func TestLimiterWindows(t *testing.T) {
	now := time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC)
	l := newLimiter(2, 3, 4)
	l.now = func() time.Time { return now }

	for i := range 2 {
		if l.allow("a") != limitOK {
			t.Fatalf("request %d should pass", i)
		}
	}
	if l.allow("a") != limitClient {
		t.Error("third request in a minute should be limited")
	}
	now = now.Add(time.Minute)
	if l.allow("a") != limitOK {
		t.Error("next minute should pass")
	}
	now = now.Add(time.Minute)
	if l.allow("a") != limitClient {
		t.Error("fourth request in a day should be limited")
	}
	if l.allow("b") != limitOK {
		t.Error("another client should pass")
	}
	if l.allow("c") != limitGlobal {
		t.Error("fifth request overall should hit the global limit")
	}
	now = now.Add(24 * time.Hour)
	if l.allow("a") != limitOK {
		t.Error("next day should reset every counter")
	}
}

func TestContextFileReloads(t *testing.T) {
	path := filepath.Join(t.TempDir(), "llms.txt")
	os.WriteFile(path, []byte("one"), 0o644)
	c := &contextFile{path: path}
	if text, _ := c.load(); text != "one" {
		t.Fatalf("text = %q", text)
	}
	os.WriteFile(path, []byte("two"), 0o644)
	os.Chtimes(path, time.Now(), time.Now().Add(time.Hour))
	if text, _ := c.load(); text != "two" {
		t.Errorf("text = %q, want reloaded content", text)
	}
}
