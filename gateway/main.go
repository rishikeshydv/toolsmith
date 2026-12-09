// Command gateway is the shared multi-tenant MCP gateway (built out in M5).
package main

import (
	"log"
	"net/http"
	"os"
)

// newMux returns the gateway's HTTP routes.
func newMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	return mux
}

func main() {
	addr := os.Getenv("GATEWAY_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	log.Printf("gateway listening on %s", addr)
	log.Fatal(http.ListenAndServe(addr, newMux()))
}
