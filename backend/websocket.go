package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strings"

	"github.com/coder/websocket"
	"github.com/jkroepke/tabernetes/backend/gateway"
)

const (
	// The subprotocols that a page asks for. The second one carries the token (in base64url without
	// padding): a browser sets no headers for a WebSocket, and a URL ends up in logs.
	protocol    = "tabernetes-gateway.v1"
	tokenPrefix = "tabernetes-gateway.token."

	minToken = 16 // characters
)

// gatewayServer lets the pods of a page use the gateway over a WebSocket. Whoever may use it acts from the
// network of this server. So a client needs the token, and the page must come from an allowed origin.
type gatewayServer struct {
	token   [sha256.Size]byte
	pages   origins
	config  gateway.Config
	clients chan struct{} // a place for each client
}

func newGateway(token string, pages origins, maxClients int) *gatewayServer {
	return &gatewayServer{token: sha256.Sum256([]byte(token)), pages: pages, clients: make(chan struct{}, maxClients)}
}

// readToken returns the token, or nothing when there is none.
func readToken(file string) (string, error) {
	token := os.Getenv(tokenEnv)
	if file != "" {
		b, err := os.ReadFile(file)
		if err != nil {
			return "", err
		}
		if token = strings.TrimSpace(string(b)); token == "" {
			return "", fmt.Errorf("%s is empty", file)
		}
	}
	if token != "" && len(token) < minToken {
		return "", fmt.Errorf("the token of the gateway is too short: it needs %d characters", minToken)
	}
	return token, nil
}

func (s *gatewayServer) allowsToken(r *http.Request) bool {
	for _, h := range r.Header.Values("Sec-WebSocket-Protocol") {
		for p := range strings.SplitSeq(h, ",") {
			enc, ok := strings.CutPrefix(strings.TrimSpace(p), tokenPrefix)
			if !ok {
				continue
			}
			token, err := base64.RawURLEncoding.DecodeString(enc)
			sum := sha256.Sum256(token)
			return err == nil && subtle.ConstantTimeCompare(sum[:], s.token[:]) == 1
		}
	}
	return false
}

func (s *gatewayServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	log := slog.With("client", r.RemoteAddr, "origin", origin)
	if f := r.Header.Get("X-Forwarded-For"); f != "" {
		log = log.With("forwardedFor", f)
	}
	switch {
	// a client that is no browser sends no origin, and the token keeps it out
	case origin != "" && !s.pages.has(origin):
		log.Warn("refused: the origin is not allowed (-origin)")
		http.Error(w, "the origin of the page is not allowed", http.StatusForbidden)
		return
	case !s.allowsToken(r):
		log.Warn("refused: wrong token")
		http.Error(w, "wrong token", http.StatusUnauthorized)
		return
	}
	select {
	case s.clients <- struct{}{}:
		defer func() { <-s.clients }()
	default:
		log.Warn("refused: too many clients (-gateway-max-clients)")
		http.Error(w, "too many clients", http.StatusServiceUnavailable)
		return
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols:       []string{protocol},
		InsecureSkipVerify: true, // the origin is checked above
	})
	if err != nil {
		log.Warn("no WebSocket", "error", err)
		return
	}
	defer ws.CloseNow()
	if ws.Subprotocol() != protocol {
		ws.Close(websocket.StatusProtocolError, "this gateway speaks "+protocol)
		return
	}
	ws.SetReadLimit(gateway.MaxMessage)
	log.Info("connected")
	err = gateway.Serve(r.Context(), conn{ws}, s.config, log)
	if errors.Is(err, gateway.ErrProtocol) {
		ws.Close(websocket.StatusProtocolError, "no message of "+protocol)
	}
	log.Info("disconnected", "reason", err)
}

// conn is a WebSocket for the gateway.
type conn struct{ ws *websocket.Conn }

func (c conn) Read(ctx context.Context) ([]byte, error) {
	typ, m, err := c.ws.Read(ctx)
	if err == nil && typ != websocket.MessageBinary {
		err = gateway.ErrProtocol
	}
	return m, err
}

func (c conn) Write(ctx context.Context, m []byte) error {
	return c.ws.Write(ctx, websocket.MessageBinary, m)
}

func (c conn) Ping(ctx context.Context) error { return c.ws.Ping(ctx) }
