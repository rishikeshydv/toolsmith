package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var uuidRE = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// Gateway serves published MCP servers over Streamable HTTP.
type Gateway struct {
	app *AppClient
}

// NewGateway returns a Gateway that resolves and calls through app.
func NewGateway(app *AppClient) *Gateway { return &Gateway{app: app} }

// Handler returns the gateway's HTTP routes.
func (g *Gateway) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/{serverId}/mcp", g.serveMCP)
	return mux
}

func (g *Gateway) serveMCP(w http.ResponseWriter, r *http.Request) {
	serverID := r.PathValue("serverId")
	if !uuidRE.MatchString(serverID) {
		http.NotFound(w, r)
		return
	}
	key, ok := bearerToken(r.Header.Get("Authorization"))
	if !ok {
		writeAuthError(w)
		return
	}
	resolved, err := g.app.Resolve(r.Context(), serverID, key)
	switch {
	case errors.Is(err, errUnauthorized):
		writeAuthError(w)
		return
	case err != nil:
		log.Printf("resolve failed for server %s: %v", serverID, err)
		writeError(w, http.StatusBadGateway, "gateway_unavailable", "The gateway could not reach the app.")
		return
	}

	srv := g.buildServer(serverID, key, resolved)
	h := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return srv }, &mcp.StreamableHTTPOptions{
		Stateless:           true,
		JSONResponse:        true,
		MaxRequestBodyBytes: maxBodyBytes,
		// The SDK's check of the Host header against loopback addresses is
		// meant for servers that run on a developer's machine and answer
		// browsers. This gateway always needs an access key (a rebinding page
		// cannot supply one) and runs behind a proxy that forwards a public
		// Host to a loopback address, where the check would refuse everything.
		DisableLocalhostProtection: true,
	})
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "The request body is larger than 1 MB.")
		} else {
			writeError(w, http.StatusBadRequest, "bad_request", "The request body could not be read.")
		}
		return
	}
	// JSON-RPC batches were removed from MCP in the 2025-06-18 revision. One
	// request must be one message: a batch would run every item at once, and a
	// single request could then turn into thousands of parallel tool calls.
	if trimmed := bytes.TrimLeft(body, " \t\r\n"); len(trimmed) > 0 && trimmed[0] == '[' {
		writeError(w, http.StatusBadRequest, "batch_not_supported", "JSON-RPC batches are not supported; send one message per request.")
		return
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	h.ServeHTTP(w, r)
}

// buildServer creates an MCP server for one resolved version. Every tool call
// is pinned to resolved.Version and carries the client's access key.
func (g *Gateway) buildServer(serverID, key string, resolved *Resolved) *mcp.Server {
	srv := mcp.NewServer(&mcp.Implementation{
		Name:    serverID,
		Version: strconv.FormatInt(resolved.Version, 10),
	}, nil)
	for _, def := range resolved.Tools {
		if !isObjectSchema(def.InputSchema) {
			log.Printf("server %s: skipping tool %q: input schema is not an object schema", serverID, def.Name)
			continue
		}
		srv.AddTool(&mcp.Tool{
			Name:        def.Name,
			Description: def.Description,
			InputSchema: def.InputSchema,
		}, g.toolHandler(serverID, key, resolved.Version))
	}
	return srv
}

func (g *Gateway) toolHandler(serverID, key string, version int64) mcp.ToolHandler {
	return func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		args := req.Params.Arguments
		if len(args) == 0 || string(args) == "null" {
			args = json.RawMessage("{}")
		}
		res, err := g.app.Call(ctx, serverID, key, version, req.Params.Name, args)
		switch {
		case errors.Is(err, errToolNotFound):
			return errorResult("tool not found"), nil
		case errors.Is(err, errUnauthorized):
			return errorResult("access key no longer valid"), nil
		case err != nil:
			log.Printf("call failed for server %s tool %q: %v", serverID, req.Params.Name, err)
			return errorResult("the tool call could not be completed"), nil
		}
		return &mcp.CallToolResult{
			Content: []mcp.Content{&mcp.TextContent{Text: res.Text}},
			IsError: res.IsError,
		}, nil
	}
}

func errorResult(msg string) *mcp.CallToolResult {
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: msg}}, IsError: true}
}

// isObjectSchema reports whether raw is a JSON object with "type": "object",
// which the SDK requires for tool input schemas.
func isObjectSchema(raw json.RawMessage) bool {
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return false
	}
	return m["type"] == "object"
}

// bearerToken extracts the token from an "Authorization: Bearer <token>" value.
func bearerToken(h string) (string, bool) {
	scheme, token, found := strings.Cut(h, " ")
	if !found || !strings.EqualFold(scheme, "Bearer") || token == "" || strings.ContainsAny(token, " \t") {
		return "", false
	}
	return token, true
}

func writeAuthError(w http.ResponseWriter) {
	w.Header().Set("WWW-Authenticate", "Bearer")
	writeError(w, http.StatusUnauthorized, "invalid_access_key", "Missing or invalid access key.")
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"code": code, "message": message}})
}
