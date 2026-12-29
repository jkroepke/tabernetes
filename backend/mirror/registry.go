package mirror

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

// registry is one that images come from, or a cache of it.
type registry struct {
	base   string
	login  string // "user:password" in base64, or empty
	client *http.Client

	mu     sync.Mutex
	tokens map[string]token // by repository
}

// token is a value of the header Authorization.
type token struct {
	value string
	until time.Time
}

func newRegistry(base, login string, client *http.Client) *registry {
	return &registry{base: base, login: login, tokens: map[string]token{}, client: client}
}

// newClient makes the client for registries. dial: of Open, or nil.
func newClient(dial func(ctx context.Context, network, addr string) (net.Conn, error)) *http.Client {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.DisableCompression = true // the bytes as they are, for ranges and digests
	t.ResponseHeaderTimeout = dialTimeout
	t.MaxIdleConnsPerHost = 16
	if dial != nil {
		t.DialContext = dial
		t.Proxy = nil // it would connect in place of dial
	}
	return &http.Client{Transport: t, CheckRedirect: redirect}
}

// redirect follows a registry to where its layers are. That is another host mostly, which gets no login, also
// not when it is a subdomain of the registry.
func redirect(r *http.Request, via []*http.Request) error {
	first := via[0].URL
	if len(via) >= 10 {
		return errors.New("too many redirects")
	}
	if first.Scheme == "https" && r.URL.Scheme != "https" {
		return errors.New("a redirect to a server without TLS")
	}
	if r.URL.Host != first.Host {
		r.Header.Del("Authorization")
	}
	return nil
}

// do sends a request. The registry says with its 401 where to get a token, which is good for a few minutes.
func (r *registry) do(ctx context.Context, method, repo, path string, header http.Header) (*http.Response, error) {
	r.mu.Lock()
	auth := r.tokens[repo]
	r.mu.Unlock()
	if time.Now().After(auth.until) {
		auth.value = ""
	}
	res, err := r.send(ctx, method, repo, path, header, auth.value)
	if err != nil || res.StatusCode != http.StatusUnauthorized {
		return res, err
	}
	challenge := res.Header.Get("Www-Authenticate")
	res.Body.Close()
	if auth, err = r.authorize(ctx, challenge); err != nil {
		return nil, err
	}
	r.mu.Lock()
	now := time.Now()
	maps.DeleteFunc(r.tokens, func(_ string, t token) bool { return now.After(t.until) })
	r.tokens[repo] = auth
	r.mu.Unlock()
	return r.send(ctx, method, repo, path, header, auth.value)
}

func (r *registry) send(ctx context.Context, method, repo, path string, header http.Header, auth string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, r.base+"/v2/"+repo+"/"+path, nil)
	if err != nil {
		return nil, err
	}
	maps.Copy(req.Header, header)
	req.Header.Set("User-Agent", "tabernetes-backend")
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	return r.client.Do(req)
}

var parameter = regexp.MustCompile(`([a-z_]+)="([^"]*)"`)

// authorize answers the challenge of a registry: with the login itself, or with a token of its token server,
// which public images need too.
func (r *registry) authorize(ctx context.Context, challenge string) (token, error) {
	scheme, rest, _ := strings.Cut(challenge, " ")
	if strings.EqualFold(scheme, "Basic") && r.login != "" {
		return token{"Basic " + r.login, time.Now().Add(time.Hour)}, nil
	}
	if !strings.EqualFold(scheme, "Bearer") {
		return token{}, statusError{"the registry", http.StatusUnauthorized}
	}
	p := map[string]string{}
	for _, m := range parameter.FindAllStringSubmatch(rest, -1) {
		p[m[1]] = m[2]
	}
	realm, err := url.Parse(p["realm"])
	if err != nil || realm.Host == "" || realm.Scheme != "https" && !strings.HasPrefix(r.base, "http://") {
		return token{}, fmt.Errorf("the registry has a token server that cannot be used: %q", p["realm"])
	}
	q := realm.Query()
	for _, k := range []string{"service", "scope"} {
		if p[k] != "" {
			q.Set(k, p[k])
		}
	}
	realm.RawQuery = q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, realm.String(), nil)
	if err != nil {
		return token{}, err
	}
	if r.login != "" {
		req.Header.Set("Authorization", "Basic "+r.login)
	}
	now := time.Now()
	res, err := r.client.Do(req)
	if err != nil {
		return token{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return token{}, statusError{"the token server " + realm.Host, res.StatusCode}
	}
	var answer struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&answer); err != nil {
		return token{}, fmt.Errorf("the token server %s: %w", realm.Host, err)
	}
	if answer.Token == "" {
		answer.Token = answer.AccessToken
	}
	if answer.Token == "" {
		return token{}, fmt.Errorf("the token server %s sent no token", realm.Host)
	}
	// 60 seconds is the default of the specification. A token must not end on its way.
	return token{"Bearer " + answer.Token, now.Add(time.Duration(max(answer.ExpiresIn, 60)-10) * time.Second)}, nil
}
