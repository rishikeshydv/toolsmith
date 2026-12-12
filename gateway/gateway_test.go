package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	testServerID = "0b8f6c1e-2d4a-4e7b-9c3d-1a2b3c4d5e6f"
	testKey      = "tsk_super_secret_key_123"
	testToken    = "gw-token-secret"
)

// fakeApp stands in for the Toolsmith app's internal gateway API.
type fakeApp struct {
	mu        sync.Mutex
	version   int64
	tools     []ToolDef
	callCount int
	calls     []map[string]json.RawMessage
	// afterResolve runs after a successful resolve (e.g. to bump the live version).
	afterResolve func(*fakeApp)
	// callStatus overrides the call response status when non-zero.
	callStatus int
	callBody   string
	result     CallResult
	tokenSeen  []string
}

func (f *fakeApp) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokenSeen = append(f.tokenSeen, r.Header.Get("Authorization"))
	if r.Header.Get("Authorization") != "Bearer "+testToken {
		http.Error(w, "bad token", http.StatusForbidden)
		return
	}
	var body map[string]json.RawMessage
	_ = json.NewDecoder(r.Body).Decode(&body)
	var key string
	_ = json.Unmarshal(body["accessKey"], &key)
	if key != testKey {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"code":"invalid_access_key"}}`))
		return
	}
	switch r.URL.Path {
	case "/api/internal/gateway/resolve":
		_ = json.NewEncoder(w).Encode(Resolved{Version: f.version, Tools: f.tools})
		if f.afterResolve != nil {
			f.afterResolve(f)
		}
	case "/api/internal/gateway/call":
		f.callCount++
		f.calls = append(f.calls, body)
		if f.callStatus != 0 {
			w.WriteHeader(f.callStatus)
			_, _ = w.Write([]byte(f.callBody))
			return
		}
		_ = json.NewEncoder(w).Encode(f.result)
	default:
		http.NotFound(w, r)
	}
}

var echoSchema = json.RawMessage(`{
  "type": "object",
  "properties": {
    "city": {"type": "string", "format": "hostname"},
    "unit": {"anyOf": [{"type": "string"}, {"type": "null"}]},
    "pt": {"$ref": "#/$defs/point"}
  },
  "required": ["city"],
  "$defs": {"point": {"type": "object", "properties": {"x": {"type": "number"}}}}
}`)

func newFake() *fakeApp {
	return &fakeApp{
		version: 3,
		tools: []ToolDef{
			{Name: "weather", Description: "Get weather", InputSchema: echoSchema},
			{Name: "ping", Description: "Ping", InputSchema: json.RawMessage(`{"type":"object"}`)},
		},
		result: CallResult{Text: "sunny"},
	}
}

// setup starts the fake app and a gateway in front of it, capturing logs.
func setup(t *testing.T, app *fakeApp) (gwURL string, logs *bytes.Buffer) {
	t.Helper()
	appSrv := httptest.NewServer(app)
	t.Cleanup(appSrv.Close)
	gw := httptest.NewServer(NewGateway(NewAppClient(appSrv.URL, testToken, nil)).Handler())
	t.Cleanup(gw.Close)
	logs = &bytes.Buffer{}
	log.SetOutput(logs)
	t.Cleanup(func() { log.SetOutput(io.Discard) })
	return gw.URL, logs
}

type headerTransport struct{ auth string }

func (h headerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	if h.auth != "" {
		r.Header.Set("Authorization", h.auth)
	}
	return http.DefaultTransport.RoundTrip(r)
}

func connect(t *testing.T, url, key string) *mcp.ClientSession {
	t.Helper()
	c := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil)
	s, err := c.Connect(context.Background(), &mcp.StreamableClientTransport{
		Endpoint:   url,
		HTTPClient: &http.Client{Transport: headerTransport{auth: "Bearer " + key}},
		MaxRetries: -1,
	}, nil)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func TestHTTPErrors(t *testing.T) {
	app := newFake()
	gw, _ := setup(t, app)
	init := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"x","version":"1"}}}`
	tests := []struct {
		name       string
		path       string
		auth       string
		wantStatus int
		wantCode   string
	}{
		{"no key", "/" + testServerID + "/mcp", "", 401, "invalid_access_key"},
		{"malformed scheme", "/" + testServerID + "/mcp", "Basic abc", 401, "invalid_access_key"},
		{"empty bearer", "/" + testServerID + "/mcp", "Bearer ", 401, "invalid_access_key"},
		{"bearer with spaces", "/" + testServerID + "/mcp", "Bearer a b", 401, "invalid_access_key"},
		{"app rejects key", "/" + testServerID + "/mcp", "Bearer wrong", 401, "invalid_access_key"},
		{"non-uuid id", "/not-a-uuid/mcp", "Bearer " + testKey, 404, ""},
		{"wrong suffix", "/" + testServerID + "/other", "Bearer " + testKey, 404, ""},
		{"extra segment", "/" + testServerID + "/mcp/x", "Bearer " + testKey, 404, ""},
		{"uppercase uuid ok", "/" + strings.ToUpper(testServerID) + "/mcp", "Bearer " + testKey, 200, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodPost, gw+tt.path, strings.NewReader(init))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Accept", "application/json, text/event-stream")
			if tt.auth != "" {
				req.Header.Set("Authorization", tt.auth)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != tt.wantStatus {
				t.Fatalf("status %d, want %d; body %s", resp.StatusCode, tt.wantStatus, body)
			}
			if tt.wantCode == "" {
				return
			}
			if got := resp.Header.Get("WWW-Authenticate"); got != "Bearer" {
				t.Errorf("WWW-Authenticate = %q", got)
			}
			var e struct {
				Error struct{ Code, Message string }
			}
			if err := json.Unmarshal(body, &e); err != nil || e.Error.Code != tt.wantCode || e.Error.Message == "" {
				t.Errorf("body = %s", body)
			}
			if strings.Contains(string(body), "wrong") {
				t.Errorf("body echoes the key: %s", body)
			}
		})
	}
}

func TestListToolsKeepsSchemas(t *testing.T) {
	app := newFake()
	gw, _ := setup(t, app)
	s := connect(t, gw+"/"+testServerID+"/mcp", testKey)

	if info := s.InitializeResult().ServerInfo; info.Name != testServerID || info.Version != "3" {
		t.Errorf("server info = %+v", info)
	}
	res, err := s.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Tools) != 2 {
		t.Fatalf("got %d tools", len(res.Tools))
	}
	var weather *mcp.Tool
	for _, tool := range res.Tools {
		if tool.Name == "weather" {
			weather = tool
		}
	}
	if weather == nil || weather.Description != "Get weather" {
		t.Fatalf("weather tool = %+v", weather)
	}
	got, _ := json.Marshal(weather.InputSchema)
	var gotV, wantV any
	if err := json.Unmarshal(got, &gotV); err != nil {
		t.Fatal(err)
	}
	_ = json.Unmarshal(echoSchema, &wantV)
	gb, _ := json.Marshal(gotV)
	wb, _ := json.Marshal(wantV)
	if string(gb) != string(wb) {
		t.Errorf("schema changed:\n got %s\nwant %s", gb, wb)
	}
}

func TestCallForwardsAndRelays(t *testing.T) {
	tests := []struct {
		name      string
		args      any
		result    CallResult
		wantArgs  string
		wantText  string
		wantIsErr bool
	}{
		{"text", map[string]any{"city": "Oslo", "n": 2}, CallResult{Text: "sunny"}, `{"city":"Oslo","n":2}`, "sunny", false},
		{"tool error", map[string]any{"city": "x"}, CallResult{IsError: true, Text: "HTTP 500"}, `{"city":"x"}`, "HTTP 500", true},
		{"no arguments", nil, CallResult{Text: "ok"}, `{}`, "ok", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			app := newFake()
			app.result = tt.result
			gw, logs := setup(t, app)
			s := connect(t, gw+"/"+testServerID+"/mcp", testKey)
			res, err := s.CallTool(context.Background(), &mcp.CallToolParams{Name: "weather", Arguments: tt.args})
			if err != nil {
				t.Fatal(err)
			}
			if res.IsError != tt.wantIsErr || len(res.Content) != 1 {
				t.Fatalf("result = %+v", res)
			}
			if txt := res.Content[0].(*mcp.TextContent).Text; txt != tt.wantText {
				t.Errorf("text = %q", txt)
			}
			app.mu.Lock()
			defer app.mu.Unlock()
			if len(app.calls) != 1 {
				t.Fatalf("app saw %d calls", len(app.calls))
			}
			c := app.calls[0]
			if string(c["tool"]) != `"weather"` || string(c["version"]) != "3" ||
				string(c["serverId"]) != `"`+testServerID+`"` || string(c["accessKey"]) != `"`+testKey+`"` {
				t.Errorf("call body = %v", c)
			}
			if string(c["arguments"]) != tt.wantArgs {
				t.Errorf("arguments = %s, want %s", c["arguments"], tt.wantArgs)
			}
			for _, a := range app.tokenSeen {
				if a != "Bearer "+testToken {
					t.Errorf("app saw Authorization %q", a)
				}
			}
			if strings.Contains(logs.String(), testKey) || strings.Contains(logs.String(), testToken) {
				t.Errorf("log leaks a secret: %s", logs)
			}
		})
	}
}

func TestVersionNotRefreshedBetweenResolveAndCall(t *testing.T) {
	app := newFake()
	app.afterResolve = func(f *fakeApp) { f.version++ }
	gw, _ := setup(t, app)
	s := connect(t, gw+"/"+testServerID+"/mcp", testKey)
	before := func() int64 { app.mu.Lock(); defer app.mu.Unlock(); return app.version }()
	if _, err := s.CallTool(context.Background(), &mcp.CallToolParams{Name: "ping"}); err != nil {
		t.Fatal(err)
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	// The resolve for this request returned `before`, then the fake bumped it.
	if got := string(app.calls[0]["version"]); got != itoa(before) {
		t.Errorf("call version = %s, want old version %d", got, before)
	}
	if app.version == before {
		t.Errorf("fake version was not bumped")
	}
}

func itoa(n int64) string { b, _ := json.Marshal(n); return string(b) }

func TestCallFailures(t *testing.T) {
	tests := []struct {
		name     string
		status   int
		body     string
		wantText string
	}{
		{"tool not found", 404, `{"error":{"code":"tool_not_found"}}`, "tool not found"},
		{"key revoked", 401, ``, "access key no longer valid"},
		{"app 500", 500, `secret internal stack trace`, "the tool call could not be completed"},
		{"app 404 other", 404, `<html>nope</html>`, "the tool call could not be completed"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			app := newFake()
			app.callStatus, app.callBody = tt.status, tt.body
			gw, logs := setup(t, app)
			s := connect(t, gw+"/"+testServerID+"/mcp", testKey)
			res, err := s.CallTool(context.Background(), &mcp.CallToolParams{Name: "ping"})
			if err != nil {
				t.Fatal(err)
			}
			if !res.IsError || res.Content[0].(*mcp.TextContent).Text != tt.wantText {
				t.Errorf("result = %+v", res)
			}
			if strings.Contains(logs.String(), testKey) {
				t.Errorf("log leaks key")
			}
		})
	}
}

func TestAppDown(t *testing.T) {
	appSrv := httptest.NewServer(newFake())
	appURL := appSrv.URL
	appSrv.Close() // nothing listens any more
	gw := httptest.NewServer(NewGateway(NewAppClient(appURL, testToken, nil)).Handler())
	defer gw.Close()
	logs := &bytes.Buffer{}
	log.SetOutput(logs)
	defer log.SetOutput(io.Discard)

	req, _ := http.NewRequest(http.MethodPost, gw.URL+"/"+testServerID+"/mcp", strings.NewReader(`{}`))
	req.Header.Set("Authorization", "Bearer "+testKey)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusBadGateway || !strings.Contains(string(body), `"gateway_unavailable"`) {
		t.Fatalf("status %d body %s", resp.StatusCode, body)
	}
	if strings.Contains(string(body), testKey) || strings.Contains(logs.String(), testKey) {
		t.Errorf("key leaked")
	}
}

func TestLargeBodyRejected(t *testing.T) {
	app := newFake()
	gw, _ := setup(t, app)
	big := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ping","arguments":{"x":"` +
		strings.Repeat("a", 2<<20) + `"}}}`
	req, _ := http.NewRequest(http.MethodPost, gw+"/"+testServerID+"/mcp", strings.NewReader(big))
	req.Header.Set("Authorization", "Bearer "+testKey)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 400 {
		t.Fatalf("status %d, want a 4xx", resp.StatusCode)
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.callCount != 0 {
		t.Errorf("oversized request reached the app")
	}
}

func TestBatchesAreRefused(t *testing.T) {
	app := newFake()
	gw, _ := setup(t, app)
	var batch strings.Builder
	batch.WriteString("[")
	for i := 0; i < 50; i++ {
		if i > 0 {
			batch.WriteString(",")
		}
		batch.WriteString(`{"jsonrpc":"2.0","id":` + itoa(int64(i+1)) + `,"method":"tools/call","params":{"name":"ping","arguments":{}}}`)
	}
	batch.WriteString("]")
	req, _ := http.NewRequest(http.MethodPost, gw+"/"+testServerID+"/mcp", strings.NewReader("  \n"+batch.String()))
	req.Header.Set("Authorization", "Bearer "+testKey)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status %d, want 400", resp.StatusCode)
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.callCount != 0 {
		t.Errorf("a batch reached the app: %d calls", app.callCount)
	}
}

func TestAPublicHostHeaderBehindAProxyIsAccepted(t *testing.T) {
	app := newFake()
	gw, _ := setup(t, app)
	body := `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`
	req, _ := http.NewRequest(http.MethodPost, gw+"/"+testServerID+"/mcp", strings.NewReader(body))
	req.Host = "gateway.example.com"
	req.Header.Set("Authorization", "Bearer "+testKey)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d, want 200 (a loopback listener behind a proxy gets a public Host)", resp.StatusCode)
	}
}

func TestConnectionsHaveTimeouts(t *testing.T) {
	for name, d := range map[string]time.Duration{
		"read header": readHeaderTimeout, "read": readTimeout, "write": writeTimeout, "idle": idleTimeout,
	} {
		if d <= 0 || d > 3*time.Minute {
			t.Errorf("%s timeout is %v, want between 0 and 3 minutes", name, d)
		}
	}
}
