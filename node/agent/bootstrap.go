package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

// The kubelet gets its client certificate with the token of the node: it asks
// for one with a CertificateSigningRequest, and the controller-manager approves
// and signs it (TLS bootstrap). It asks for its node at the same time, which
// fails without the certificate. The next try comes 0.8 to 1.6 s later, and the
// kubelet looks only once per second whether it has its node, before it asks for
// its pods: in most starts, all of them came a second later. In a VM in a tab
// the agent does the same while containerd starts, and the kubelet finds its
// certificate as after a restart.

const kubeletDir = "/var/lib/kubelet"

// kubeletKubeconfig is a kubeconfig of the kubelet with these credentials.
func kubeletKubeconfig(user string) string {
	return fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: tabernetes
  cluster:
    server: https://%s:6443
    certificate-authority: /etc/kubernetes/pki/ca.crt
contexts:
- name: tabernetes
  context: {cluster: tabernetes, user: kubelet}
current-context: tabernetes
users:
- name: kubelet
  user: {%s}
`, apiserverIP, user)
}

// bootstrapAhead starts the bootstrap. The function that it returns waits for the end.
func bootstrapAhead(ctx context.Context, tok offerToken) (wait func()) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	go func() {
		defer cancel()
		if err := bootstrapKubelet(ctx, apiClient(tok, nil, tok.Token), "https://"+apiserverIP+":6443", tok.Name, kubeletDir); err != nil {
			log.Printf("the kubelet has to ask for its certificate: %v", err)
		}
	}()
	return func() { <-ctx.Done() }
}

// bootstrapKubelet writes the client certificate and the kubeconfig of the
// kubelet to dir. client has the token of the node.
func bootstrapKubelet(ctx context.Context, client *http.Client, server, name, dir string) error {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return err
	}
	request, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{
		Subject: pkix.Name{Organization: []string{"system:nodes"}, CommonName: "system:node:" + name},
	}, key)
	if err != nil {
		return err
	}
	body, err := json.Marshal(map[string]any{
		"apiVersion": "certificates.k8s.io/v1",
		"kind":       "CertificateSigningRequest",
		"metadata":   map[string]any{"generateName": "csr-"},
		"spec": map[string]any{
			"request":    pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: request}),
			"signerName": "kubernetes.io/kube-apiserver-client-kubelet",
			"usages":     []string{"digital signature", "client auth"},
		},
	})
	if err != nil {
		return err
	}
	requests := server + "/apis/certificates.k8s.io/v1/certificatesigningrequests"
	var event struct {
		Object struct {
			Metadata struct{ Name string }
			Status   struct{ Certificate []byte }
		}
	}
	csr := &event.Object
	if err := apiRequest(ctx, client, http.MethodPost, requests, body, func(answer *json.Decoder) error {
		return answer.Decode(csr)
	}); err != nil {
		return err
	}
	query := url.Values{"watch": {"true"}, "fieldSelector": {"metadata.name=" + csr.Metadata.Name}}
	if err := apiRequest(ctx, client, http.MethodGet, requests+"?"+query.Encode(), nil, func(events *json.Decoder) error {
		for len(csr.Status.Certificate) == 0 {
			if err := events.Decode(&event); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return err
	}
	// the names and the format of the kubelet
	pair := append(csr.Status.Certificate, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})...)
	pki := filepath.Join(dir, "pki")
	file, current := filepath.Join(pki, "kubelet-client-"+time.Now().Format("2006-01-02-15-04-05")+".pem"), filepath.Join(pki, "kubelet-client-current.pem")
	return errors.Join(
		os.MkdirAll(pki, 0o755),
		os.WriteFile(file, pair, 0o600),
		os.Symlink(file, current),
		os.WriteFile(filepath.Join(dir, "kubeconfig"), []byte(kubeletKubeconfig("client-certificate: "+current+", client-key: "+current)), 0o600),
	)
}

// apiRequest gives read the answer of the kube-apiserver.
func apiRequest(ctx context.Context, client *http.Client, method, url string, body []byte, read func(*json.Decoder) error) error {
	req, err := http.NewRequestWithContext(ctx, method, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		message, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("%s: %s", resp.Status, message)
	}
	return read(json.NewDecoder(resp.Body))
}

// apiClient is a client for the kube-apiserver with a certificate or a token.
func apiClient(tok offerToken, certificates []tls.Certificate, token string) *http.Client {
	cas := x509.NewCertPool()
	cas.AppendCertsFromPEM([]byte(tok.CA))
	return &http.Client{Transport: bearer{token, &http.Transport{
		IdleConnTimeout:       5 * time.Second,
		ResponseHeaderTimeout: 5 * time.Second,
		TLSClientConfig:       &tls.Config{Certificates: certificates, RootCAs: cas},
	}}}
}

// bearer sends a token with every request.
type bearer struct {
	token string
	http.RoundTripper
}

func (b bearer) RoundTrip(req *http.Request) (*http.Response, error) {
	if b.token != "" {
		req = req.Clone(req.Context())
		req.Header.Set("Authorization", "Bearer "+b.token)
	}
	return b.RoundTripper.RoundTrip(req)
}
