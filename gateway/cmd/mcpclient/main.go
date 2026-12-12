// Command mcpclient is a small reference client for a Toolsmith MCP endpoint,
// built on the official MCP Go SDK.
//
//	mcpclient -url URL -key KEY list
//	mcpclient -url URL -key KEY call TOOL '{"json":"args"}'
//	mcpclient -url URL -key KEY -expect-401 list
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"os"
	"sync/atomic"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// bearerTransport adds the access key to every request.
// It also remembers the first HTTP status it saw, because the SDK's connect
// error text does not carry the numeric code.
type bearerTransport struct {
	key         string
	base        http.RoundTripper
	firstStatus atomic.Int32
}

func (t *bearerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+t.key)
	resp, err := t.base.RoundTrip(r)
	if err == nil {
		t.firstStatus.CompareAndSwap(0, int32(resp.StatusCode))
	}
	return resp, err
}

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	fs := flag.NewFlagSet("mcpclient", flag.ContinueOnError)
	url := fs.String("url", "", "MCP endpoint URL")
	key := fs.String("key", "", "access key (sent as Authorization: Bearer)")
	expect401 := fs.Bool("expect-401", false, "succeed only if connecting fails with HTTP 401")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	rest := fs.Args()
	if *url == "" || len(rest) == 0 {
		fmt.Fprintln(os.Stderr, "usage: mcpclient -url URL -key KEY [-expect-401] list | call TOOL [JSON]")
		return 2
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	transport := &bearerTransport{key: *key, base: http.DefaultTransport}
	client := mcp.NewClient(&mcp.Implementation{Name: "mcpclient", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   *url,
		HTTPClient: &http.Client{Transport: transport},
		MaxRetries: -1,
	}, nil)
	if *expect401 {
		if err != nil && transport.firstStatus.Load() == http.StatusUnauthorized {
			fmt.Println("unauthorized")
			return 0
		}
		if err == nil {
			session.Close()
			fmt.Fprintln(os.Stderr, "expected a 401 but the connection succeeded")
		} else {
			fmt.Fprintln(os.Stderr, "expected a 401 but got:", err)
		}
		return 1
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "connect:", err)
		return 1
	}
	defer session.Close()

	switch rest[0] {
	case "list":
		for tool, err := range session.Tools(ctx, nil) {
			if err != nil {
				fmt.Fprintln(os.Stderr, "list:", err)
				return 1
			}
			fmt.Println(tool.Name)
		}
		return 0
	case "call":
		if len(rest) < 2 {
			fmt.Fprintln(os.Stderr, "call needs a tool name")
			return 2
		}
		callArgs := map[string]any{}
		if len(rest) > 2 {
			if err := json.Unmarshal([]byte(rest[2]), &callArgs); err != nil {
				fmt.Fprintln(os.Stderr, "arguments must be a JSON object:", err)
				return 2
			}
		}
		res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: rest[1], Arguments: callArgs})
		if err != nil {
			fmt.Fprintln(os.Stderr, "call:", err)
			return 1
		}
		for _, c := range res.Content {
			if t, ok := c.(*mcp.TextContent); ok {
				fmt.Println(t.Text)
			}
		}
		if res.IsError {
			return 1
		}
		return 0
	}
	fmt.Fprintln(os.Stderr, "unknown command:", rest[0])
	return 2
}
