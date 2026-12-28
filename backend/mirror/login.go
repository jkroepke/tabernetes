package mirror

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const dockerHub = "docker.io"

// canonical returns the name that images have for a registry: Docker Hub has several.
func canonical(name string) string {
	if name == "index.docker.io" || name == "registry-1.docker.io" {
		return dockerHub
	}
	return name
}

// parseLogins reads the logins of a config.json of Docker: by registry, user:password in base64. It is
// empty for one whose login is not in the file.
func parseLogins(config string) (map[string]string, error) {
	logins := map[string]string{}
	if strings.TrimSpace(config) == "" {
		return logins, nil
	}
	var file struct {
		Auths map[string]struct {
			Auth          string `json:"auth"`
			Username      string `json:"username"`
			Password      string `json:"password"`
			IdentityToken string `json:"identitytoken"`
		} `json:"auths"`
	}
	if err := json.Unmarshal([]byte(config), &file); err != nil {
		// not the error itself, which may have a part of a password
		return nil, errors.New("the Docker config is no JSON with auths")
	}
	for key, a := range file.Auths {
		// Docker Hub is https://index.docker.io/v1/
		name := strings.TrimPrefix(strings.TrimPrefix(key, "https://"), "http://")
		name, _, _ = strings.Cut(name, "/")
		name = canonical(name)
		login := a.Auth
		if a.Username != "" {
			login = base64.StdEncoding.EncodeToString([]byte(a.Username + ":" + a.Password))
		}
		if login != "" {
			b, err := base64.StdEncoding.DecodeString(login)
			if err != nil || !strings.Contains(string(b), ":") {
				return nil, fmt.Errorf("the Docker config has no user:password in base64 for %s", name)
			}
			if a.IdentityToken != "" {
				return nil, fmt.Errorf("the Docker config has an identity token for %s, use a user and an access token", name)
			}
		}
		if logins[name] == "" {
			logins[name] = login
		}
	}
	return logins, nil
}
