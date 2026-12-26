package main

import (
	"crypto/x509"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The steps of the page "Generate Certificates Manually" of the Kubernetes
// documentation. The output is that of OpenSSL 3, which also accepted the files.
const sslPage = `
cat > csr.conf <<'EOF'
[ req ]
default_bits = 2048
prompt = no
default_md = sha256
req_extensions = req_ext
distinguished_name = dn

[ dn ]
C = DE
O = a, b # a comment
CN = $ENV::IP

[ req_ext ]
subjectAltName = @alt_names

[ alt_names ]
DNS.1 = kubernetes
DNS.2 = kubernetes.default
IP.1 = 10.0.0.1

[ v3_ext ]
authorityKeyIdentifier=keyid,issuer:always
basicConstraints=CA:FALSE
keyUsage=keyEncipherment,dataEncipherment
extendedKeyUsage=serverAuth,clientAuth
subjectAltName=@alt_names
EOF
openssl genrsa -out ca.key 2048
openssl req -x509 -new -noenc -key ca.key -subj "/CN=ca" -days 10000 -out ca.crt
openssl genrsa -out server.key 2048
IP=10.0.0.1 openssl req -new -key server.key -out server.csr -config csr.conf
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key \
    -CAcreateserial -out server.crt -days 10000 \
    -extensions v3_ext -extfile csr.conf -sha256
openssl req -noout -text -in ./server.csr
openssl x509 -noout -text -in ./server.crt
openssl verify -CAfile ca.crt server.crt
`

const sslPageOutput = `Certificate request self-signature ok
subject=C=DE, O="a, b", CN=10.0.0.1
Certificate Request:
    Data:
        Version: 1 (0x0)
        Subject: C=DE, O="a, b", CN=10.0.0.1
        Subject Public Key Info:
            Public Key Algorithm: rsaEncryption
                Public-Key: (2048 bit)
                Modulus:
                Exponent: 65537 (0x10001)
        Attributes:
            Requested Extensions:
                X509v3 Subject Alternative Name: 
                    DNS:kubernetes, DNS:kubernetes.default, IP Address:10.0.0.1
    Signature Algorithm: sha256WithRSAEncryption
    Signature Value:
Certificate:
    Data:
        Version: 3 (0x2)
        Serial Number:
        Signature Algorithm: sha256WithRSAEncryption
        Issuer: CN=ca
        Validity
            Not Before: 
            Not After : 
        Subject: C=DE, O="a, b", CN=10.0.0.1
        Subject Public Key Info:
            Public Key Algorithm: rsaEncryption
                Public-Key: (2048 bit)
                Modulus:
                Exponent: 65537 (0x10001)
        X509v3 extensions:
            X509v3 Authority Key Identifier: 
                keyid:
                DirName:/CN=ca
                serial:
            X509v3 Basic Constraints: 
                CA:FALSE
            X509v3 Key Usage: 
                Key Encipherment, Data Encipherment
            X509v3 Extended Key Usage: 
                TLS Web Server Authentication, TLS Web Client Authentication
            X509v3 Subject Alternative Name: 
                DNS:kubernetes, DNS:kubernetes.default, IP Address:10.0.0.1
            X509v3 Subject Key Identifier: 
    Signature Algorithm: sha256WithRSAEncryption
    Signature Value:
server.crt: OK
`

func TestOpenSSLPage(t *testing.T) {
	out, code := sh(t, sslPage)
	out = regexp.MustCompile(`(?m)^ +([0-9A-Fa-f]{2}:)+([0-9A-Fa-f]{2})?\n`).ReplaceAllString(out, "")
	out = regexp.MustCompile(`(keyid|serial):[0-9A-F:]+|(Not Before|Not After ): .*`).ReplaceAllStringFunc(out, func(s string) string {
		if i := strings.Index(s, ": "); i > 0 {
			return s[:i+2]
		}
		return s[:strings.Index(s, ":")+1]
	})
	if out != sslPageOutput || code != 0 {
		t.Errorf("exit %d:\n%s", code, out)
	}
}

// A self-signed certificate of OpenSSL 3.0.13, and how it shows it.
const sslCert = `-----BEGIN CERTIFICATE-----
MIIB1TCCAXygAwIBAgICEmcwCgYIKoZIzj0EAwIwMTELMAkGA1UEBhMCREUxEzAR
BgNVBAoMCkFjbWUsIEluYy4xDTALBgNVBAMMBGFjbWUwHhcNMjYxMjI2MDUyMjU0
WhcNMzYxMjIzMDUyMjU0WjAxMQswCQYDVQQGEwJERTETMBEGA1UECgwKQWNtZSwg
SW5jLjENMAsGA1UEAwwEYWNtZTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABMsz
5Oc4sY/dDyZajiZRPp7OaOQ2A4fr0ooMJVxp6pjy2XcJDiD2K+yw3Mt3SiyjuP9u
oVQlb7R2T7u98nyJF1mjgYMwgYAwHQYDVR0OBBYEFKcgrbU6fEpeJX2Vc+I59z9C
V5cKMB8GA1UdIwQYMBaAFKcgrbU6fEpeJX2Vc+I59z9CV5cKMA8GA1UdEwEB/wQF
MAMBAf8wHQYDVR0RBBYwFIIEYWNtZYIGKi5hY21lhwQKAAABMA4GA1UdDwEB/wQE
AwIChDAKBggqhkjOPQQDAgNHADBEAiA7jiPaG1s29gC9xY9/6cJRxKb32IhIn5sv
ALbEeQMgqAIgFeSHVL72v6RrE0ZhgruEBShgDh8NaQP3bqKM5D58Kxs=
-----END CERTIFICATE-----
`

const sslText = `Certificate:
    Data:
        Version: 3 (0x2)
        Serial Number: 4711 (0x1267)
        Signature Algorithm: ecdsa-with-SHA256
        Issuer: C=DE, O="Acme, Inc.", CN=acme
        Validity
            Not Before: Dec 26 05:22:54 2026 GMT
            Not After : Dec 23 05:22:54 2036 GMT
        Subject: C=DE, O="Acme, Inc.", CN=acme
        Subject Public Key Info:
            Public Key Algorithm: id-ecPublicKey
                Public-Key: (256 bit)
                pub:
                    04:cb:33:e4:e7:38:b1:8f:dd:0f:26:5a:8e:26:51:
                    3e:9e:ce:68:e4:36:03:87:eb:d2:8a:0c:25:5c:69:
                    ea:98:f2:d9:77:09:0e:20:f6:2b:ec:b0:dc:cb:77:
                    4a:2c:a3:b8:ff:6e:a1:54:25:6f:b4:76:4f:bb:bd:
                    f2:7c:89:17:59
                ASN1 OID: prime256v1
                NIST CURVE: P-256
        X509v3 extensions:
            X509v3 Subject Key Identifier: 
                A7:20:AD:B5:3A:7C:4A:5E:25:7D:95:73:E2:39:F7:3F:42:57:97:0A
            X509v3 Authority Key Identifier: 
                A7:20:AD:B5:3A:7C:4A:5E:25:7D:95:73:E2:39:F7:3F:42:57:97:0A
            X509v3 Basic Constraints: critical
                CA:TRUE
            X509v3 Subject Alternative Name: 
                DNS:acme, DNS:*.acme, IP Address:10.0.0.1
            X509v3 Key Usage: critical
                Digital Signature, Certificate Sign
    Signature Algorithm: ecdsa-with-SHA256
    Signature Value:
        30:44:02:20:3b:8e:23:da:1b:5b:36:f6:00:bd:c5:8f:7f:e9:
        c2:51:c4:a6:f7:d8:88:48:9f:9b:2f:00:b6:c4:79:03:20:a8:
        02:20:15:e4:87:54:be:f6:bf:a4:6b:13:46:61:82:bb:84:05:
        28:60:0e:1f:0d:69:03:f7:6e:a2:8c:e4:3e:7c:2b:1b
`

func TestOpenSSL(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.crt"), []byte(sslCert), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		script, want string // want is a regular expression
		code         int
	}{
		{"openssl x509 -in $D/a.crt -noout -text", regexp.QuoteMeta(sslText), 0},
		{"openssl x509 -in $D/a.crt -noout -subject -issuer -serial -dates -fingerprint -sha256", regexp.QuoteMeta(`subject=C=DE, O="Acme, Inc.", CN=acme
issuer=C=DE, O="Acme, Inc.", CN=acme
serial=1267
notBefore=Dec 26 05:22:54 2026 GMT
notAfter=Dec 23 05:22:54 2036 GMT
sha256 Fingerprint=24:CC:79:0A:6E:A7:8E:84:9E:89:6A:BF:5D:8D:27:64:39:0D:B6:52:F9:3A:B1:34:99:A7:FE:86:7B:C3:22:7B
`), 0},
		{"openssl x509 -in $D/a.crt -noout -subject -nameopt RFC2253", regexp.QuoteMeta(`subject=CN=acme,O=Acme\, Inc.,C=DE
`), 0},
		{"echo hi | openssl dgst -sha256", `SHA2-256\(stdin\)= 98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4\n`, 0},
		{"echo hi | openssl sha256 -r", `98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4 \*stdin\n`, 0},
		{"printf '%060d' 0 | openssl base64", `(MDAw){16}\n(MDAw){4}\n`, 0},
		{"echo aGkK | openssl enc -d -base64", `hi\n`, 0},
		{"openssl rand -hex 16", `[0-9a-f]{32}\n`, 0},
		{"openssl rand -base64 48", `[A-Za-z0-9+/]{64}\n`, 0},
		{"openssl passwd -apr1 -salt abcdefgh secret", `\$apr1\$abcdefgh\$h9FWgUz3n9YxylKLlR5SQ/\n`, 0},
		{"openssl passwd -1 -salt abc 'a longer password, more than sixteen'", `\$1\$abc\$ErlI6YcIr8n7qoyFJsVDH\.\n`, 0},
		{"openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout k -out c -subj /O=a+OU=b/CN=c -addext 'subjectAltName = DNS:c' && openssl x509 -in c -noout -subject -ext subjectAltName,basicConstraints",
			`-----\nsubject=O=a \+ OU=b, CN=c\nX509v3 Subject Alternative Name: \n    DNS:c\nX509v3 Basic Constraints: critical\n    CA:TRUE\n`, 0},
		{"openssl genpkey -algorithm ed25519 | tee k | openssl pkey -pubout -out p; openssl req -new -key k -subj /CN=x | openssl req -noout -verify -subject", `Certificate request self-signature verify OK\nsubject=CN=x\n`, 0},
		{"openssl ecparam -name prime256v1 -genkey -noout -out k; head -1 k; openssl ec -in k -pubout -out p; echo hi > f; openssl dgst -sha256 -sign k -out s f; openssl dgst -sha256 -verify p -signature s f; echo no > f; openssl dgst -sha256 -verify p -signature s f",
			`-----BEGIN EC PRIVATE KEY-----\nVerified OK\nVerification failure\n`, 1},
		{"openssl genrsa -out k 2048; openssl req -new -key k -out r -subj /CN=a -addext subjectAltName=DNS:a; openssl x509 -req -in r -signkey k -out c -copy_extensions copy 2> /dev/null; openssl x509 -in c -noout -checkhost a; openssl verify -CAfile c c; [ \"$(openssl x509 -in c -noout -modulus | openssl md5)\" = \"$(openssl rsa -in k -noout -modulus | openssl md5)\" ] && echo same",
			`Hostname a does match certificate\nc: OK\nsame\n`, 0},
		{"openssl genrsa -out k; openssl req -new -key k", `openssl req: no subject: .*-subj /CN=<name>\n`, 1},
		{"openssl req -x509 -newkey rsa:2048 -subj /CN=a", `openssl req: the private key cannot be encrypted here: add -noenc\n`, 1},
		{"openssl req -new -newkey rsa:2048 -noenc -subj CN=a", `-----\nopenssl req: subject name is expected to be in the format /type0=.*\n`, 1},
		{"openssl x509 -in nothing", `openssl x509: Could not open file or uri for loading certificate from nothing: No such file or directory\n`, 1},
		{"echo | openssl x509", `openssl x509: .*\n`, 1},
		{"openssl s_client -connect example.com:443", `openssl s_client: example.com is not inside the cluster: .*\n`, 1},
		{"openssl foo", `Invalid command 'foo'; type "help" for a list.\n`, 1},
	} {
		got, code := sh(t, strings.ReplaceAll(tc.script, "$D", dir))
		if !regexp.MustCompile(`^`+tc.want+`$`).MatchString(got) || code != tc.code {
			t.Errorf("%s: %q (exit %d), want %q (%d)", tc.script, got, code, tc.want, tc.code)
		}
	}
}

// Without WebCrypto, or for a size that it does not make.
func TestRSAKey(t *testing.T) {
	k, err := rsaKey(t.Context(), 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil || len(der) < 1200 {
		t.Errorf("%d bytes, %v", len(der), err)
	}
	if _, err := rsaKey(t.Context(), 512); err == nil {
		t.Error("a key of 512 bits is not secure")
	}
}
