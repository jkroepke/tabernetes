package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBootstrapKubelet(t *testing.T) {
	var certificate []byte
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer id.secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodPost {
			var csr struct {
				Spec struct {
					Request    []byte
					SignerName string
				}
			}
			if err := json.NewDecoder(r.Body).Decode(&csr); err != nil || csr.Spec.SignerName != "kubernetes.io/kube-apiserver-client-kubelet" {
				t.Error(csr, err)
			}
			block, _ := pem.Decode(csr.Spec.Request)
			request, err := x509.ParseCertificateRequest(block.Bytes)
			if err != nil || request.Subject.String() != "CN=system:node:node-1,O=system:nodes" {
				t.Fatal(request, err)
			}
			certificate = sign(t, request)
			w.WriteHeader(http.StatusCreated)
			fmt.Fprintln(w, `{"metadata": {"name": "csr-x"}, "status": {}}`)
			return
		}
		if q := r.URL.Query(); q.Get("watch") != "true" || q.Get("fieldSelector") != "metadata.name=csr-x" {
			t.Error(r.URL)
		}
		signed, _ := json.Marshal(certificate)
		for _, status := range []string{`{}`, `{"conditions": [{"type": "Approved"}]}`, `{"certificate": ` + string(signed) + `}`} {
			fmt.Fprintln(w, `{"type": "MODIFIED", "object": {"metadata": {"name": "csr-x"}, "status": `+status+`}}`)
			w.(http.Flusher).Flush()
		}
		<-r.Context().Done()
	}))
	defer s.Close()
	dir := t.TempDir()
	if err := bootstrapKubelet(t.Context(), apiClient(offerToken{}, nil, "id.secret"), s.URL, "node-1", dir); err != nil {
		t.Fatal(err)
	}
	current := filepath.Join(dir, "pki", "kubelet-client-current.pem")
	if _, err := tls.LoadX509KeyPair(current, current); err != nil {
		t.Error(err)
	}
	// the kubelet replaces it only if it is a link
	if to, err := os.Readlink(current); err != nil || !strings.HasPrefix(to, filepath.Join(dir, "pki", "kubelet-client-2")) {
		t.Error(to, err)
	}
	if b, err := os.ReadFile(filepath.Join(dir, "kubeconfig")); err != nil || !strings.Contains(string(b), "client-certificate: "+current) {
		t.Errorf("%s %v", b, err)
	}
	if err := bootstrapKubelet(t.Context(), apiClient(offerToken{}, nil, "x"), s.URL, "node-1", t.TempDir()); err == nil || !strings.Contains(err.Error(), "401") {
		t.Error("a wrong token:", err)
	}
}

// sign is what the controller-manager does.
func sign(t *testing.T, request *x509.CertificateRequest) []byte {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "ca"}, IsCA: true}
	der, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: request.Subject, NotAfter: time.Now().Add(time.Hour),
	}, ca, request.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}
