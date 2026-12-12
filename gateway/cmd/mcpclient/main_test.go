package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestExpect401(t *testing.T) {
	tests := []struct {
		name   string
		status int
		want   int
	}{
		{"401 succeeds", http.StatusUnauthorized, 0},
		{"500 fails", http.StatusInternalServerError, 1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tt.status)
			}))
			defer srv.Close()
			if got := run([]string{"-url", srv.URL, "-key", "k", "-expect-401", "list"}); got != tt.want {
				t.Errorf("exit = %d, want %d", got, tt.want)
			}
		})
	}
}

func TestUsage(t *testing.T) {
	if got := run([]string{"-key", "k", "list"}); got != 2 {
		t.Errorf("exit = %d, want 2", got)
	}
}
