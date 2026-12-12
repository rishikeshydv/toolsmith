package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

var (
	// errUnauthorized means the app rejected the access key.
	errUnauthorized = errors.New("access key rejected")
	// errToolNotFound means the app has no such tool in the pinned version.
	errToolNotFound = errors.New("tool not found")
)

// ToolDef is one tool as returned by the app's resolve endpoint.
type ToolDef struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
}

// Resolved is the app's answer to a resolve request.
type Resolved struct {
	Version int64     `json:"version"`
	Tools   []ToolDef `json:"tools"`
}

// CallResult is the app's answer to a call request.
type CallResult struct {
	IsError bool   `json:"isError"`
	Text    string `json:"text"`
}

// AppClient talks to the app's internal gateway API.
type AppClient struct {
	baseURL string
	token   string
	http    *http.Client
}

// NewAppClient returns a client for the app at baseURL, authenticating with
// token. A nil httpClient gets a client with the upstream timeout.
func NewAppClient(baseURL, token string, httpClient *http.Client) *AppClient {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: upstreamTimeout}
	}
	return &AppClient{baseURL: strings.TrimRight(baseURL, "/"), token: token, http: httpClient}
}

// Resolve looks up the live version and tools for serverID using accessKey.
// It returns errUnauthorized when the app answers 401.
func (c *AppClient) Resolve(ctx context.Context, serverID, accessKey string) (*Resolved, error) {
	var out Resolved
	err := c.post(ctx, "/api/internal/gateway/resolve",
		map[string]string{"serverId": serverID, "accessKey": accessKey}, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// Call runs tool against the pinned version. arguments must be a JSON object.
// It returns errUnauthorized on 401 and errToolNotFound on 404 tool_not_found.
func (c *AppClient) Call(ctx context.Context, serverID, accessKey string, version int64, tool string, arguments json.RawMessage) (*CallResult, error) {
	body := struct {
		ServerID  string          `json:"serverId"`
		AccessKey string          `json:"accessKey"`
		Version   int64           `json:"version"`
		Tool      string          `json:"tool"`
		Arguments json.RawMessage `json:"arguments"`
	}{serverID, accessKey, version, tool, arguments}
	var out CallResult
	if err := c.post(ctx, "/api/internal/gateway/call", body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// post sends a JSON body and decodes a 200 response into out. Returned errors
// never contain the request body (which carries the access key).
func (c *AppClient) post(ctx context.Context, path string, body, out any) error {
	payload, err := json.Marshal(body)
	if err != nil {
		return errors.New("encode request")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, bytes.NewReader(payload))
	if err != nil {
		return errors.New("build upstream request")
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		// Not wrapped: keeps upstream detail out of anything sent to clients.
		return errors.New("app unreachable")
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
		if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(out); err != nil {
			return errors.New("app returned an invalid response")
		}
		return nil
	case http.StatusUnauthorized:
		return errUnauthorized
	case http.StatusNotFound:
		if strings.HasSuffix(path, "/call") && isToolNotFound(resp.Body) {
			return errToolNotFound
		}
	}
	return fmt.Errorf("app returned status %d", resp.StatusCode)
}

func isToolNotFound(r io.Reader) bool {
	var e struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.NewDecoder(io.LimitReader(r, 1<<20)).Decode(&e); err != nil {
		return false
	}
	return e.Error.Code == "tool_not_found"
}
