package main

import (
	"errors"
	"time"
)

const (
	defaultAddr   = ":8080"
	defaultAppURL = "http://localhost:3000"

	readHeaderTimeout = 10 * time.Second
	// A request (headers and body) must arrive within this time, and an idle
	// connection is closed after idleTimeout: without them anyone, with or
	// without a key, can hold connections open for ever.
	readTimeout = 30 * time.Second
	// A call may take up to upstreamTimeout (the app's own limits are shorter);
	// the answer must be written within this time.
	writeTimeout    = 100 * time.Second
	idleTimeout     = 60 * time.Second
	upstreamTimeout = 60 * time.Second
	shutdownTimeout = 15 * time.Second
	maxBodyBytes    = 1 << 20 // 1 MB
)

// Config holds the gateway's runtime settings, read from the environment.
type Config struct {
	// Addr is the listen address (GATEWAY_ADDR).
	Addr string
	// AppURL is the base URL of the Toolsmith app (APP_URL).
	AppURL string
	// Token authenticates the gateway to the app's internal API (GATEWAY_TOKEN).
	Token string
}

// LoadConfig builds a Config using getenv (os.Getenv in production).
// It fails when GATEWAY_TOKEN is empty.
func LoadConfig(getenv func(string) string) (Config, error) {
	cfg := Config{
		Addr:   getenv("GATEWAY_ADDR"),
		AppURL: getenv("APP_URL"),
		Token:  getenv("GATEWAY_TOKEN"),
	}
	if cfg.Addr == "" {
		cfg.Addr = defaultAddr
	}
	if cfg.AppURL == "" {
		cfg.AppURL = defaultAppURL
	}
	if cfg.Token == "" {
		return Config{}, errors.New("GATEWAY_TOKEN is required: set it to the shared secret the app expects on /api/internal/gateway/*")
	}
	return cfg, nil
}
