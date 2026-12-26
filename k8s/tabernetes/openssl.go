package main

import (
	"bytes"
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/md5"
	"crypto/rand"
	"crypto/rsa"
	_ "crypto/sha1"
	_ "crypto/sha256"
	_ "crypto/sha512"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"syscall/js"
	"time"

	"mvdan.cc/sh/v3/interp"
)

// openssl makes and shows the keys and certificates of guides with crypto/x509:
// the commands, the options and the output of OpenSSL 3, as far as guides for
// Kubernetes use them. openssltext.go has the names, the configuration file,
// the extensions and -text. It asks nothing: a subject comes with -subj or from
// the configuration file, and private keys are not encrypted.
func openssl(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	if len(args) == 0 || args[0] == "help" || args[0] == "-help" || args[0] == "--help" {
		names := make([]string, 0, len(sslCommands))
		for name := range sslCommands {
			names = append(names, name)
		}
		slices.Sort(names)
		fmt.Fprintln(hc.Stderr, "usage: openssl <command> [options]\ncommands: "+strings.Join(names, " "))
		return nil
	}
	name := args[0]
	if _, ok := sslHashes[name]; ok { // openssl sha256 is openssl dgst -sha256
		args = append([]string{"dgst", "-" + name}, args[1:]...)
	}
	c, ok := sslCommands[args[0]]
	if !ok {
		return fail(hc, 1, "Invalid command '%s'; type \"help\" for a list.", name)
	}
	s := &ssl{ctx: ctx, hc: hc}
	err := s.parse(args[0], args[1:], c)
	if err == nil {
		err = c.run(s)
	}
	if err == nil && ctx.Err() != nil {
		return ctx.Err()
	}
	var code interp.ExitStatus
	if err != nil && !errors.As(err, &code) {
		return fail(hc, 1, "openssl %s: %v", name, err)
	}
	return err
}

type sslCommand struct {
	flags  string // without a value
	values string // with one
	run    func(*ssl) error
}

// The options without an effect: what they turn off or on is not there, or
// always so.
const sslIgnored = " batch utf8 verbose quiet nodes noenc nocrypt "

var sslCommands map[string]sslCommand

func init() {
	const digests = " sha1 sha224 sha256 sha384 sha512 md5"
	key := sslCommand{"pubin pubout noout text check modulus traditional topk8", "in out inform outform passin passout", (*ssl).key}
	b64 := sslCommand{"d e A a base64", "in out", (*ssl).base64}
	sslCommands = map[string]sslCommand{
		"base64":   b64,
		"dgst":     {"hex binary r" + digests, "out hmac sign verify signature", (*ssl).dgst},
		"ec":       key,
		"ecparam":  {"genkey noout list_curves", "name out", (*ssl).ecparam},
		"enc":      b64,
		"genpkey":  {"", "algorithm pkeyopt out outform", (*ssl).genpkey},
		"genrsa":   {"traditional", "out", (*ssl).genrsa},
		"passwd":   {"apr1 1 stdin", "salt", (*ssl).passwd},
		"pkcs8":    key,
		"pkey":     key,
		"rand":     {"hex base64", "out", (*ssl).rand},
		"req":      {"new x509 noout text subject pubkey verify modulus" + digests, "key newkey pkeyopt keyout in out inform outform subj days config extensions reqexts addext set_serial nameopt CA CAkey", (*ssl).req},
		"rsa":      key,
		"s_client": {"showcerts ign_eof", "connect servername CAfile", (*ssl).client},
		"verify":   {"", "CAfile untrusted verify_hostname", (*ssl).verify},
		"version": {"a v", "", func(s *ssl) error {
			fmt.Fprintln(s.hc.Stdout, "OpenSSL 3 of Tabernetes: its usual commands, with the crypto packages of Go")
			return nil
		}},
		"x509": {"req noout text subject issuer dates startdate enddate serial fingerprint pubkey modulus CAcreateserial new" + digests, "in out inform outform CA CAkey CAserial signkey key days extfile extensions copy_extensions set_serial checkend checkhost checkip ext nameopt", (*ssl).x509},
	}
}

var sslHashes = map[string]crypto.Hash{
	"sha1": crypto.SHA1, "sha224": crypto.SHA224, "sha256": crypto.SHA256, "sha384": crypto.SHA384, "sha512": crypto.SHA512, "md5": crypto.MD5,
}

// ssl is one run of openssl.
type ssl struct {
	ctx   context.Context
	hc    interp.HandlerContext
	opts  map[string][]string
	order []string // the options as they came
	args  []string
}

func (s *ssl) parse(name string, args []string, c sslCommand) error {
	s.opts = map[string][]string{}
	in := func(list, o string) bool { return strings.Contains(" "+list+" ", " "+o+" ") }
	for len(args) > 0 {
		a := args[0]
		args = args[1:]
		if len(a) < 2 || a[0] != '-' {
			s.args = append(s.args, a)
			continue
		}
		o := strings.TrimPrefix(a[1:], "-")
		value := ""
		switch {
		case in(c.values, o):
			if len(args) == 0 {
				return fmt.Errorf("Option %s needs a value", a)
			}
			value, args = args[0], args[1:]
		case in(c.flags, o), in(sslIgnored, o):
		default:
			return fmt.Errorf("Unknown option or cipher: %s", o)
		}
		s.opts[o] = append(s.opts[o], value)
		s.order = append(s.order, o)
	}
	return nil
}

func (s *ssl) has(o string) bool { return len(s.opts[o]) > 0 }

func (s *ssl) opt(o string) string {
	if v := s.opts[o]; len(v) > 0 {
		return v[len(v)-1]
	}
	return ""
}

func (s *ssl) hash() crypto.Hash {
	for name, h := range sslHashes {
		if s.has(name) {
			return h
		}
	}
	return crypto.SHA256
}

func (s *ssl) read(name, what string) ([]byte, error) {
	if name == "" || name == "-" || name == "/dev/stdin" {
		return io.ReadAll(stdinOf(s.hc))
	}
	b, err := os.ReadFile(abs(s.hc, name))
	if err != nil {
		return nil, fmt.Errorf("Could not open file or uri for loading %s from %s: %v", what, name, unwrap(err))
	}
	return b, nil
}

func (s *ssl) write(name string, b []byte, mode os.FileMode) error {
	if name == "" || name == "-" || name == "/dev/stdout" {
		_, err := s.hc.Stdout.Write(b)
		return err
	}
	if name == "/dev/null" {
		return nil
	}
	if err := os.WriteFile(abs(s.hc, name), b, mode); err != nil {
		return fmt.Errorf("Can't open \"%s\" for writing, %v", name, unwrap(err))
	}
	return nil
}

// encode is PEM, or DER with -outform der.
func (s *ssl) encode(kind string, der []byte) []byte {
	if strings.EqualFold(s.opt("outform"), "der") {
		return der
	}
	return pem.EncodeToMemory(&pem.Block{Type: kind, Bytes: der})
}

// blocks returns the DER of the PEM blocks of these kinds, or all of b if it is
// no PEM.
func blocks(b []byte, kinds ...string) (out []*pem.Block) {
	if !bytes.Contains(b, []byte("-----BEGIN ")) {
		return []*pem.Block{{Type: kinds[0], Bytes: b}}
	}
	for {
		var p *pem.Block
		if p, b = pem.Decode(b); p == nil {
			return out
		}
		if slices.Contains(kinds, p.Type) {
			out = append(out, p)
		}
	}
}

func (s *ssl) certs(name, what string) ([]*x509.Certificate, error) {
	b, err := s.read(name, what)
	if err != nil {
		return nil, err
	}
	var out []*x509.Certificate
	for _, p := range blocks(b, "CERTIFICATE", "TRUSTED CERTIFICATE", "X509 CERTIFICATE") {
		c, err := x509.ParseCertificate(p.Bytes)
		if err != nil {
			return nil, fmt.Errorf("Could not read %s from %s: %v", what, sslFile(name), err)
		}
		out = append(out, c)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("Could not find %s from %s", what, sslFile(name))
	}
	return out, nil
}

func sslFile(name string) string {
	if name == "" || name == "-" {
		return "<stdin>"
	}
	return name
}

func (s *ssl) request(name string) (*x509.CertificateRequest, error) {
	b, err := s.read(name, "certificate request")
	if err != nil {
		return nil, err
	}
	p := blocks(b, "CERTIFICATE REQUEST", "NEW CERTIFICATE REQUEST")
	if len(p) == 0 {
		return nil, fmt.Errorf("Unable to load X509 request from %s", sslFile(name))
	}
	return x509.ParseCertificateRequest(p[0].Bytes)
}

func (s *ssl) private(name string) (crypto.Signer, error) {
	b, err := s.read(name, "private key")
	if err != nil {
		return nil, err
	}
	for _, p := range blocks(b, "PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "ENCRYPTED PRIVATE KEY") {
		if p.Type == "ENCRYPTED PRIVATE KEY" || p.Headers["DEK-Info"] != "" {
			return nil, errors.New("encrypted private keys are not supported here")
		}
		if k, err := x509.ParsePKCS8PrivateKey(p.Bytes); err == nil {
			if k, ok := k.(crypto.Signer); ok {
				return k, nil
			}
		}
		if k, err := x509.ParsePKCS1PrivateKey(p.Bytes); err == nil {
			return k, nil
		}
		if k, err := x509.ParseECPrivateKey(p.Bytes); err == nil {
			return k, nil
		}
	}
	return nil, fmt.Errorf("Could not read private key from %s", sslFile(name))
}

func (s *ssl) public(name string) (any, error) {
	b, err := s.read(name, "Public Key")
	if err != nil {
		return nil, err
	}
	for _, p := range blocks(b, "PUBLIC KEY", "RSA PUBLIC KEY") {
		if k, err := x509.ParsePKIXPublicKey(p.Bytes); err == nil {
			return k, nil
		}
		if k, err := x509.ParsePKCS1PublicKey(p.Bytes); err == nil {
			return k, nil
		}
	}
	return nil, fmt.Errorf("Could not read Public Key from %s", sslFile(name))
}

// rsaKey lets the browser make the key: a key of 3072 bits takes Go in Wasm
// many seconds, and WebCrypto a tenth of one.
func rsaKey(ctx context.Context, bits int) (crypto.Signer, error) {
	subtle := js.Undefined()
	if c := js.Global().Get("crypto"); c.Type() == js.TypeObject {
		subtle = c.Get("subtle")
	}
	if bits < 1024 || bits > 16384 || bits%8 != 0 || subtle.Type() != js.TypeObject {
		return rsa.GenerateKey(rand.Reader, bits)
	}
	exponent := js.Global().Get("Uint8Array").New(3)
	exponent.SetIndex(0, 1)
	exponent.SetIndex(2, 1)
	pair, err := await(ctx, subtle.Call("generateKey", map[string]any{
		"name": "RSASSA-PKCS1-v1_5", "modulusLength": bits, "publicExponent": exponent, "hash": "SHA-256",
	}, true, []any{"sign", "verify"}))
	if err != nil {
		return nil, err
	}
	der, err := await(ctx, subtle.Call("exportKey", "pkcs8", pair.Get("privateKey")))
	if err != nil {
		return nil, err
	}
	a := js.Global().Get("Uint8Array").New(der)
	b := make([]byte, a.Length())
	js.CopyBytesToGo(b, a)
	k, err := x509.ParsePKCS8PrivateKey(b)
	if err != nil {
		return nil, err
	}
	return k.(crypto.Signer), nil
}

var sslCurves = map[string]elliptic.Curve{
	"prime256v1": elliptic.P256(), "P-256": elliptic.P256(), "secp256r1": elliptic.P256(),
	"secp384r1": elliptic.P384(), "P-384": elliptic.P384(), "secp521r1": elliptic.P521(), "P-521": elliptic.P521(),
}

func curveKey(name string) (crypto.Signer, error) {
	c, ok := sslCurves[name]
	if !ok {
		return nil, fmt.Errorf("unknown curve name (%s): prime256v1, secp384r1 and secp521r1 are there", name)
	}
	return ecdsa.GenerateKey(c, rand.Reader)
}

// newKey makes a key for -newkey and genpkey: rsa, rsa:<bits>, ec, ed25519 and
// their -pkeyopt.
func (s *ssl) newKey(kind string, bits int) (crypto.Signer, error) {
	kind, size, _ := strings.Cut(strings.ToLower(kind), ":")
	if size != "" {
		var err error
		if bits, err = strconv.Atoi(size); err != nil {
			return nil, fmt.Errorf("Bad key size %q", size)
		}
	}
	curve := ""
	for _, o := range s.opts["pkeyopt"] {
		switch k, v, _ := strings.Cut(o, ":"); k {
		case "rsa_keygen_bits":
			var err error
			if bits, err = strconv.Atoi(v); err != nil {
				return nil, fmt.Errorf("Error setting %s parameter", o)
			}
		case "ec_paramgen_curve":
			curve = v
		case "ec_param_enc": // named_curve, as always
		default:
			return nil, fmt.Errorf("Error setting %s parameter", o)
		}
	}
	switch kind {
	case "rsa":
		return rsaKey(s.ctx, bits)
	case "ec":
		if curve == "" {
			return nil, errors.New("no curve: use -pkeyopt ec_paramgen_curve:prime256v1")
		}
		return curveKey(curve)
	case "ed25519":
		_, k, err := ed25519.GenerateKey(rand.Reader)
		return k, err
	}
	return nil, fmt.Errorf("Algorithm %s not found: rsa, ec and ed25519 are there", kind)
}

func (s *ssl) writeKey(name string, k crypto.Signer) error {
	der, err := x509.MarshalPKCS8PrivateKey(k)
	if err != nil {
		return err
	}
	kind := "PRIVATE KEY"
	if s.has("traditional") {
		switch k := k.(type) {
		case *rsa.PrivateKey:
			kind, der = "RSA PRIVATE KEY", x509.MarshalPKCS1PrivateKey(k)
		case *ecdsa.PrivateKey:
			kind = "EC PRIVATE KEY"
			if der, err = x509.MarshalECPrivateKey(k); err != nil {
				return err
			}
		}
	}
	return s.write(name, s.encode(kind, der), 0o600)
}

func (s *ssl) genrsa() error {
	bits := 2048
	if len(s.args) > 0 {
		var err error
		if bits, err = strconv.Atoi(s.args[0]); err != nil {
			return fmt.Errorf("Can't parse %q as a number", s.args[0])
		}
	}
	k, err := rsaKey(s.ctx, bits)
	if err != nil {
		return err
	}
	return s.writeKey(s.opt("out"), k)
}

func (s *ssl) genpkey() error {
	k, err := s.newKey(s.opt("algorithm"), 2048)
	if err != nil {
		return err
	}
	return s.writeKey(s.opt("out"), k)
}

func (s *ssl) ecparam() error {
	if s.has("list_curves") {
		fmt.Fprint(s.hc.Stdout, "  secp384r1 : NIST/SECG curve over a 384 bit prime field\n  secp521r1 : NIST/SECG curve over a 521 bit prime field\n  prime256v1: X9.62/SECG curve over a 256 bit prime field\n")
		return nil
	}
	if !s.has("genkey") {
		return errors.New("only -name <curve> -genkey and -list_curves are there")
	}
	k, err := curveKey(s.opt("name"))
	if err != nil {
		return err
	}
	s.opts["traditional"] = []string{""}
	return s.writeKey(s.opt("out"), k)
}

// key is openssl pkey, rsa, ec and pkcs8: converts and shows keys.
func (s *ssl) key() error {
	var priv crypto.Signer
	var pub any
	var err error
	if s.has("pubin") {
		pub, err = s.public(s.opt("in"))
	} else if priv, err = s.private(s.opt("in")); err == nil {
		pub = priv.Public()
	}
	if err != nil {
		return err
	}
	if s.has("check") {
		fmt.Fprintln(s.hc.Stdout, "Key is valid")
	}
	if s.has("text") {
		if priv != nil {
			s.write("", privateText(priv), 0)
		} else {
			s.write("", publicText(pub, ""), 0)
		}
	}
	if s.has("modulus") {
		s.modulus(pub)
	}
	if s.has("noout") {
		return nil
	}
	if s.has("pubin") || s.has("pubout") {
		return s.writePublic(s.opt("out"), pub)
	}
	return s.writeKey(s.opt("out"), priv)
}

func (s *ssl) writePublic(name string, pub any) error {
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return err
	}
	return s.write(name, s.encode("PUBLIC KEY", der), 0o644)
}

func isRSA(k crypto.Signer) bool {
	_, ok := k.(*rsa.PrivateKey)
	return ok
}

func (s *ssl) modulus(pub any) {
	if k, ok := pub.(*rsa.PublicKey); ok {
		fmt.Fprintf(s.hc.Stdout, "Modulus=%X\n", k.N)
	} else {
		fmt.Fprintln(s.hc.Stdout, "Modulus=No modulus for this public key type")
	}
}

func (s *ssl) rand() error {
	if len(s.args) != 1 {
		return errors.New("usage: openssl rand [-hex | -base64] [-out file] <bytes>")
	}
	n, err := strconv.Atoi(s.args[0])
	if err != nil || n < 0 || n > 1<<30 {
		return fmt.Errorf("Can't parse %q as a number", s.args[0])
	}
	b := make([]byte, n)
	rand.Read(b)
	switch {
	case s.has("hex"):
		b = []byte(hex.EncodeToString(b) + "\n")
	case s.has("base64"):
		b = wrap64(b)
	}
	return s.write(s.opt("out"), b, 0o600)
}

// wrap64 is Base64 in lines of 64 characters, as OpenSSL writes it.
func wrap64(b []byte) []byte {
	var out bytes.Buffer
	for text := base64.StdEncoding.EncodeToString(b); text != ""; {
		n := min(64, len(text))
		out.WriteString(text[:n] + "\n")
		text = text[n:]
	}
	return out.Bytes()
}

func (s *ssl) base64() error {
	name := s.opt("in")
	if len(s.args) > 0 {
		name = s.args[0]
	}
	b, err := s.read(name, "data")
	if err != nil {
		return err
	}
	switch {
	case s.has("d"):
		if b, err = base64.StdEncoding.DecodeString(strings.Join(strings.Fields(string(b)), "")); err != nil {
			return errors.New("error reading input file: this is not Base64")
		}
	case s.has("A"):
		b = []byte(base64.StdEncoding.EncodeToString(b))
	default:
		b = wrap64(b)
	}
	return s.write(s.opt("out"), b, 0o644)
}

func (s *ssl) dgst() error {
	h := s.hash()
	files := s.args
	if len(files) == 0 {
		files = []string{""}
	}
	title := map[crypto.Hash]string{crypto.MD5: "MD5", crypto.SHA1: "SHA1", crypto.SHA224: "SHA2-224", crypto.SHA256: "SHA2-256", crypto.SHA384: "SHA2-384", crypto.SHA512: "SHA2-512"}[h]
	var out bytes.Buffer
	for _, f := range files {
		b, err := s.read(f, "data")
		if err != nil {
			return err
		}
		var sum []byte
		name := title
		if s.has("hmac") {
			m := hmac.New(h.New, []byte(s.opt("hmac")))
			m.Write(b)
			sum, name = m.Sum(nil), "HMAC-"+title
		} else {
			d := h.New()
			d.Write(b)
			sum = d.Sum(nil)
		}
		if s.has("sign") {
			k, err := s.private(s.opt("sign"))
			if err != nil {
				return err
			}
			if sum, err = k.Sign(rand.Reader, sum, h); err != nil {
				return err
			}
			if !s.has("hex") {
				out.Write(sum)
				continue
			}
			if name = "ECDSA-" + title; isRSA(k) {
				name = "RSA-" + title
			}
		}
		if s.has("verify") {
			pub, err := s.public(s.opt("verify"))
			if err != nil {
				return err
			}
			sig, err := s.read(s.opt("signature"), "signature")
			if err != nil {
				return err
			}
			good := false
			switch k := pub.(type) {
			case *rsa.PublicKey:
				good = rsa.VerifyPKCS1v15(k, h, sum, sig) == nil
			case *ecdsa.PublicKey:
				good = ecdsa.VerifyASN1(k, sum, sig)
			}
			if !good {
				fmt.Fprintln(s.hc.Stdout, "Verification failure")
				return interp.ExitStatus(1)
			}
			fmt.Fprintln(s.hc.Stdout, "Verified OK")
			continue
		}
		if f == "" {
			f = "stdin"
		}
		switch {
		case s.has("binary"):
			out.Write(sum)
		case s.has("r"):
			fmt.Fprintf(&out, "%x *%s\n", sum, f)
		default:
			fmt.Fprintf(&out, "%s(%s)= %x\n", name, f, sum)
		}
	}
	return s.write(s.opt("out"), out.Bytes(), 0o644)
}

// passwd makes the MD5 hashes of Apache (-apr1) and of crypt (-1), for the
// users of an Ingress controller.
func (s *ssl) passwd() error {
	magic := "$1$"
	if s.has("apr1") {
		magic = "$apr1$"
	} else if !s.has("1") {
		return errors.New("only -apr1 and -1 are there")
	}
	words := s.args
	if s.has("stdin") {
		words = lines(stdinOf(s.hc))
	}
	if len(words) == 0 {
		return errors.New("usage: openssl passwd -apr1 [-salt salt] <password>... | -stdin")
	}
	for _, w := range words {
		salt := s.opt("salt")
		if salt == "" {
			b := make([]byte, 6)
			rand.Read(b)
			salt = strings.NewReplacer("+", ".", "=", "").Replace(base64.StdEncoding.EncodeToString(b))
		}
		fmt.Fprintln(s.hc.Stdout, md5crypt(w, salt[:min(8, len(salt))], magic))
	}
	return nil
}

func md5crypt(password, salt, magic string) string {
	sum := func(parts ...string) string {
		b := md5.Sum([]byte(strings.Join(parts, "")))
		return string(b[:])
	}
	last := sum(password, salt, password)
	text := password + magic + salt
	for n := len(password); n > 0; n -= 16 {
		text += last[:min(n, 16)]
	}
	for n := len(password); n > 0; n >>= 1 {
		if n&1 == 1 {
			text += "\x00"
		} else {
			text += password[:1]
		}
	}
	last = sum(text)
	for i := range 1000 {
		var p [4]string
		if p[0], p[3] = last, password; i&1 == 1 {
			p[0], p[3] = password, last
		}
		if i%3 != 0 {
			p[1] = salt
		}
		if i%7 != 0 {
			p[2] = password
		}
		last = sum(p[:]...)
	}
	const digits = "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
	out := magic + salt + "$"
	add := func(v uint, n int) {
		for range n {
			out += digits[v&63 : v&63+1]
			v >>= 6
		}
	}
	for _, i := range [][3]int{{0, 6, 12}, {1, 7, 13}, {2, 8, 14}, {3, 9, 15}, {4, 10, 5}} {
		add(uint(last[i[0]])<<16|uint(last[i[1]])<<8|uint(last[i[2]]), 4)
	}
	add(uint(last[11]), 2)
	return out
}

// req makes a certificate signing request, or with -x509 a self-signed
// certificate, and shows requests.
func (s *ssl) req() error {
	conf, err := s.config(s.opt("config"))
	if err != nil {
		return err
	}
	making := s.has("new") || s.has("newkey") || s.has("x509") && !s.has("in")
	if !making {
		r, err := s.request(s.opt("in"))
		if err != nil {
			return err
		}
		if !s.has("x509") {
			return s.showRequest(r)
		}
		return errors.New("-x509 with -in is not supported here: use openssl x509 -req -signkey <key>")
	}

	var k crypto.Signer
	if s.has("key") {
		k, err = s.private(s.opt("key"))
	} else {
		bits := 2048
		if v := conf.get("req", "default_bits"); v != "" {
			bits, _ = strconv.Atoi(v)
		}
		if !s.has("noenc") && !s.has("nodes") && conf.get("req", "encrypt_key") != "no" {
			return errors.New("the private key cannot be encrypted here: add -noenc")
		}
		kind := s.opt("newkey")
		if kind == "" {
			kind = "rsa"
		}
		k, err = s.newKey(kind, bits)
	}
	if err != nil {
		return err
	}
	if !s.has("key") {
		out := s.opt("keyout")
		if out == "" {
			if out = conf.get("req", "default_keyfile"); out == "" {
				out = "privkey.pem"
			}
		}
		if err := s.writeKey(out, k); err != nil {
			return err
		}
		fmt.Fprintln(s.hc.Stderr, "-----")
	}

	subject, err := s.subject(conf)
	if err != nil {
		return err
	}
	section := s.opt("extensions")
	if section == "" {
		section = s.opt("reqexts")
	}
	if section == "" {
		section = conf.get("req", map[bool]string{true: "x509_extensions", false: "req_extensions"}[s.has("x509")])
	}
	var lines []confLine
	if section != "" {
		if lines, err = conf.section(section); err != nil {
			return err
		}
	}
	for _, a := range s.opts["addext"] {
		name, value, ok := strings.Cut(a, "=")
		if !ok {
			return fmt.Errorf("Error parsing extension: %s", a)
		}
		lines = append(lines, confLine{strings.TrimSpace(name), strings.TrimSpace(value)})
	}
	if s.has("x509") {
		c := &certificate{subject: subject, public: k.Public(), key: k, days: 30, lines: lines, conf: conf}
		if s.opt("config") == "" { // the defaults of openssl.cnf
			c.defaults = []confLine{{"basicConstraints", "critical,CA:TRUE"}}
		}
		if s.has("CA") {
			if err := s.authority(c); err != nil {
				return err
			}
		}
		der, err := s.sign(c)
		if err != nil {
			return err
		}
		return s.showCertificate(der, !s.has("noout"))
	}
	exts, err := conf.extensions(lines, k.Public(), nil)
	if err != nil {
		return err
	}
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{
		RawSubject: subject, ExtraExtensions: exts, SignatureAlgorithm: signatureOf(k, s.hash()),
	}, k)
	if err != nil {
		return err
	}
	r, err := x509.ParseCertificateRequest(der)
	if err != nil {
		return err
	}
	return s.showRequest(r)
}

func (s *ssl) showRequest(r *x509.CertificateRequest) error {
	if s.has("verify") {
		if err := r.CheckSignature(); err != nil {
			return errors.New("Certificate request self-signature verify failure")
		}
		fmt.Fprintln(s.hc.Stderr, "Certificate request self-signature verify OK")
	}
	var out bytes.Buffer
	for _, o := range s.order {
		switch o {
		case "text":
			out.Write(requestText(r))
		case "subject":
			fmt.Fprintf(&out, "subject=%s\n", nameText(r.RawSubject, s.opt("nameopt")))
		case "pubkey":
			der, _ := x509.MarshalPKIXPublicKey(r.PublicKey)
			pem.Encode(&out, &pem.Block{Type: "PUBLIC KEY", Bytes: der})
		case "modulus":
			s.write(s.opt("out"), out.Bytes(), 0o644)
			out.Reset()
			s.modulus(r.PublicKey)
		}
	}
	if !s.has("noout") {
		out.Write(s.encode("CERTIFICATE REQUEST", r.Raw))
	}
	return s.write(s.opt("out"), out.Bytes(), 0o644)
}

// certificate is what a new certificate consists of. Without an issuer it is
// signed with its own key.
type certificate struct {
	subject  []byte
	public   any
	issuer   *x509.Certificate
	key      crypto.Signer // of the issuer
	days     int
	conf     *sslConf
	lines    []confLine // extensions
	defaults []confLine // the ones that count when lines does not have them
	serial   *big.Int
}

func (s *ssl) sign(c *certificate) ([]byte, error) {
	if s.has("days") {
		var err error
		if c.days, err = strconv.Atoi(s.opt("days")); err != nil {
			return nil, fmt.Errorf("Can't parse %q as a number", s.opt("days"))
		}
	}
	if v := s.opt("set_serial"); v != "" {
		n, ok := new(big.Int).SetString(v, 0)
		if !ok {
			return nil, fmt.Errorf("bad serial number %q", v)
		}
		c.serial = n
	}
	if c.serial == nil {
		c.serial = newSerial()
	}
	lines := slices.Clone(c.lines)
	for _, d := range append([]confLine{{"subjectKeyIdentifier", "hash"}, {"authorityKeyIdentifier", "keyid"}}, c.defaults...) {
		if !slices.ContainsFunc(lines, func(l confLine) bool { return l.name == d.name }) {
			lines = append(lines, d)
		}
	}
	exts, err := c.conf.extensions(lines, c.public, c.issuer)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC().Truncate(time.Second)
	t := &x509.Certificate{
		SerialNumber: c.serial, RawSubject: c.subject, ExtraExtensions: exts,
		NotBefore: now, NotAfter: now.AddDate(0, 0, c.days), SignatureAlgorithm: signatureOf(c.key, s.hash()),
	}
	parent := c.issuer
	if parent == nil {
		parent = t
	}
	return x509.CreateCertificate(rand.Reader, t, parent, c.public, c.key)
}

func newSerial() *big.Int {
	b := make([]byte, 20)
	rand.Read(b)
	b[0] = b[0]&0x7f | 1
	return new(big.Int).SetBytes(b)
}

func signatureOf(k crypto.Signer, h crypto.Hash) x509.SignatureAlgorithm {
	switch k.(type) {
	case *rsa.PrivateKey:
		return map[crypto.Hash]x509.SignatureAlgorithm{crypto.SHA1: x509.SHA1WithRSA, crypto.SHA384: x509.SHA384WithRSA, crypto.SHA512: x509.SHA512WithRSA, crypto.SHA256: x509.SHA256WithRSA}[h]
	case *ecdsa.PrivateKey:
		return map[crypto.Hash]x509.SignatureAlgorithm{crypto.SHA1: x509.ECDSAWithSHA1, crypto.SHA384: x509.ECDSAWithSHA384, crypto.SHA512: x509.ECDSAWithSHA512, crypto.SHA256: x509.ECDSAWithSHA256}[h]
	}
	return 0
}

// authority sets the issuer of c from -CA and -CAkey.
func (s *ssl) authority(c *certificate) error {
	ca, err := s.certs(s.opt("CA"), "CA certificate")
	if err != nil {
		return err
	}
	name := s.opt("CAkey")
	if name == "" {
		name = s.opt("CA")
	}
	if c.issuer = ca[0]; c.key == nil || s.has("CA") {
		if c.key, err = s.private(name); err != nil {
			return err
		}
	}
	if p, ok := c.key.Public().(interface{ Equal(crypto.PublicKey) bool }); !ok || !p.Equal(ca[0].PublicKey) {
		return errors.New("CA certificate and CA private key do not match")
	}
	return nil
}

// x509 shows certificates, and with -req it signs a request.
func (s *ssl) x509() error {
	if !s.has("req") {
		c, err := s.certs(s.opt("in"), "certificate")
		if err != nil {
			return err
		}
		return s.showCertificate(c[0].Raw, !s.has("noout"))
	}
	r, err := s.request(s.opt("in"))
	if err != nil {
		return err
	}
	if err := r.CheckSignature(); err != nil {
		return errors.New("Certificate request self-signature did not match the contents")
	}
	fmt.Fprintf(s.hc.Stderr, "Certificate request self-signature ok\nsubject=%s\n", nameText(r.RawSubject, ""))
	conf, err := s.config(s.opt("extfile"))
	if err != nil {
		return err
	}
	c := &certificate{subject: r.RawSubject, public: r.PublicKey, days: 30, conf: conf}
	if s.has("extfile") {
		section := s.opt("extensions")
		if section == "" {
			section = conf.get("", "extensions")
		}
		if c.lines, err = conf.section(section); err != nil {
			return err
		}
	}
	if v := s.opt("copy_extensions"); v == "copy" || v == "copyall" {
		c.lines = append(c.lines, copied(r.Extensions, c.lines)...)
	}
	name := s.opt("signkey")
	if name == "" {
		name = s.opt("key")
	}
	switch {
	case s.has("CA"):
		if err := s.authority(c); err != nil {
			return err
		}
		if err := s.serial(c); err != nil {
			return err
		}
	case name != "":
		if c.key, err = s.private(name); err != nil {
			return err
		}
		c.public = c.key.Public()
	default:
		return errors.New("We need a private key to sign with: use -CA <file> -CAkey <file> or -signkey <file>")
	}
	der, err := s.sign(c)
	if err != nil {
		return err
	}
	return s.showCertificate(der, !s.has("noout"))
}

// serial takes the next number of the file of -CAserial, which is ca.srl for a
// CA in ca.crt.
func (s *ssl) serial(c *certificate) error {
	if s.has("set_serial") {
		return nil
	}
	name := s.opt("CAserial")
	if name == "" {
		name = s.opt("CA")
		if i := strings.LastIndex(name, "."); i > strings.LastIndex(name, "/") {
			name = name[:i]
		}
		name += ".srl"
	}
	b, err := os.ReadFile(abs(s.hc, name))
	if err == nil {
		n, ok := new(big.Int).SetString(strings.TrimSpace(string(b)), 16)
		if !ok {
			return fmt.Errorf("unable to load number from %s", name)
		}
		c.serial = n.Add(n, big.NewInt(1))
	} else if s.has("CAserial") && !s.has("CAcreateserial") {
		return fmt.Errorf("Can't open \"%s\" for reading, %v", name, unwrap(err))
	} else {
		c.serial = newSerial()
		if !s.has("CAcreateserial") {
			return nil
		}
	}
	return s.write(name, []byte(serialText(c.serial)+"\n"), 0o644)
}

func (s *ssl) showCertificate(der []byte, pemToo bool) error {
	c, err := x509.ParseCertificate(der)
	if err != nil {
		return err
	}
	var out bytes.Buffer
	date := func(name string, t time.Time) { fmt.Fprintf(&out, "%s=%s\n", name, sslTime(t)) }
	code := 0
	for _, o := range s.order {
		switch o {
		case "text":
			out.Write(certificateText(c))
		case "subject":
			fmt.Fprintf(&out, "subject=%s\n", nameText(c.RawSubject, s.opt("nameopt")))
		case "issuer":
			fmt.Fprintf(&out, "issuer=%s\n", nameText(c.RawIssuer, s.opt("nameopt")))
		case "dates":
			date("notBefore", c.NotBefore)
			date("notAfter", c.NotAfter)
		case "startdate":
			date("notBefore", c.NotBefore)
		case "enddate":
			date("notAfter", c.NotAfter)
		case "serial":
			fmt.Fprintf(&out, "serial=%s\n", serialText(c.SerialNumber))
		case "fingerprint":
			h, name := crypto.SHA1, "sha1"
			for n := range sslHashes {
				if s.has(n) {
					h, name = sslHashes[n], n
				}
			}
			d := h.New()
			d.Write(der)
			fmt.Fprintf(&out, "%s Fingerprint=%s\n", name, colons(d.Sum(nil)))
		case "pubkey":
			b, _ := x509.MarshalPKIXPublicKey(c.PublicKey)
			pem.Encode(&out, &pem.Block{Type: "PUBLIC KEY", Bytes: b})
		case "modulus":
			s.write(s.opt("out"), out.Bytes(), 0o644)
			out.Reset()
			s.modulus(c.PublicKey)
		case "ext":
			b, err := namedExtensions(c.Extensions, s.opt("ext"))
			if err != nil {
				return err
			}
			out.Write(b)
		case "checkend":
			n, err := strconv.ParseInt(s.opt("checkend"), 10, 64)
			if err != nil {
				return fmt.Errorf("Can't parse %q as a number", s.opt("checkend"))
			}
			if time.Now().Add(time.Duration(n) * time.Second).After(c.NotAfter) {
				fmt.Fprintln(&out, "Certificate will expire")
				code = 1
			} else {
				fmt.Fprintln(&out, "Certificate will not expire")
			}
		case "checkhost", "checkip":
			kind, name := map[string]string{"checkhost": "Hostname", "checkip": "IP"}[o], s.opt(o)
			if err := c.VerifyHostname(name); err != nil {
				fmt.Fprintf(&out, "%s %s does NOT match certificate\n", kind, name)
				code = 1
			} else {
				fmt.Fprintf(&out, "%s %s does match certificate\n", kind, name)
			}
		}
	}
	if pemToo {
		out.Write(s.encode("CERTIFICATE", der))
	}
	if err := s.write(s.opt("out"), out.Bytes(), 0o644); err != nil {
		return err
	}
	return exitCode(code)
}

func pool(certs []*x509.Certificate) *x509.CertPool {
	p := x509.NewCertPool()
	for _, c := range certs {
		p.AddCert(c)
	}
	return p
}

// verifyError is the number and the text that OpenSSL has for an error of Verify.
func verifyError(c *x509.Certificate, err error) (int, string) {
	var invalid x509.CertificateInvalidError
	var unknown x509.UnknownAuthorityError
	var host x509.HostnameError
	switch {
	case err == nil:
		return 0, "ok"
	case errors.As(err, &invalid) && invalid.Reason == x509.Expired:
		if time.Now().Before(c.NotBefore) {
			return 9, "certificate is not yet valid"
		}
		return 10, "certificate has expired"
	case errors.As(err, &host):
		return 62, "hostname mismatch"
	case errors.As(err, &unknown) && bytes.Equal(c.RawIssuer, c.RawSubject):
		return 18, "self-signed certificate"
	case errors.As(err, &unknown):
		return 20, "unable to get local issuer certificate"
	}
	return 1, err.Error()
}

func (s *ssl) verify() error {
	var roots, others []*x509.Certificate
	var err error
	if s.has("CAfile") {
		if roots, err = s.certs(s.opt("CAfile"), "CA certificate"); err != nil {
			return err
		}
	}
	if s.has("untrusted") {
		if others, err = s.certs(s.opt("untrusted"), "untrusted certificates"); err != nil {
			return err
		}
	}
	files := s.args
	if len(files) == 0 {
		files = []string{""}
	}
	code := 0
	for _, f := range files {
		c, err := s.certs(f, "certificate")
		if err != nil {
			return err
		}
		_, err = c[0].Verify(x509.VerifyOptions{Roots: pool(roots), Intermediates: pool(others), DNSName: s.opt("verify_hostname"), KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}})
		if f == "" {
			f = "stdin"
		}
		if n, text := verifyError(c[0], err); n != 0 {
			fmt.Fprintf(s.hc.Stderr, "%s\nerror %d at 0 depth lookup: %s\nerror %s: verification failed\n", nameText(c[0].RawSubject, ""), n, text, f)
			code = 2
			continue
		}
		fmt.Fprintf(s.hc.Stdout, "%s: OK\n", f)
	}
	return exitCode(code)
}

// client is openssl s_client for the servers inside the cluster: it shows their
// certificates, sends stdin and ends with it.
func (s *ssl) client() error {
	addr := s.opt("connect")
	if len(s.args) > 0 {
		addr = s.args[0]
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return errors.New("use -connect <address>:<port>")
	}
	if !inWasm(host) {
		return fmt.Errorf("%s is not inside the cluster: the browser opens no connections to other servers, and it shows their certificates itself", host)
	}
	conn, err := dialWasm(s.ctx, "tcp", addr)
	if err != nil {
		return fmt.Errorf("connect: %v", err)
	}
	defer conn.Close()
	stop := context.AfterFunc(s.ctx, func() { conn.Close() })
	defer stop()
	name := s.opt("servername")
	if name == "" && net.ParseIP(host) == nil {
		name = host
	}
	t := tls.Client(conn, &tls.Config{ServerName: name, InsecureSkipVerify: true})
	fmt.Fprintln(s.hc.Stdout, "CONNECTED(00000003)")
	if err := t.HandshakeContext(s.ctx); err != nil {
		return err
	}
	st := t.ConnectionState()
	chain := st.PeerCertificates
	var roots []*x509.Certificate
	if s.has("CAfile") {
		if roots, err = s.certs(s.opt("CAfile"), "CA certificate"); err != nil {
			return err
		}
	}
	_, err = chain[0].Verify(x509.VerifyOptions{Roots: pool(roots), Intermediates: pool(chain[1:]), KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}})
	n, text := verifyError(chain[0], err)
	var out bytes.Buffer
	fmt.Fprintln(&out, "---\nCertificate chain")
	for i, c := range chain {
		fmt.Fprintf(&out, " %d s:%s\n   i:%s\n   v:NotBefore: %s; NotAfter: %s\n", i, nameText(c.RawSubject, ""), nameText(c.RawIssuer, ""), sslTime(c.NotBefore), sslTime(c.NotAfter))
		if s.has("showcerts") {
			pem.Encode(&out, &pem.Block{Type: "CERTIFICATE", Bytes: c.Raw})
		}
	}
	fmt.Fprintln(&out, "---\nServer certificate")
	if !s.has("showcerts") {
		pem.Encode(&out, &pem.Block{Type: "CERTIFICATE", Bytes: chain[0].Raw})
	}
	fmt.Fprintf(&out, "subject=%s\nissuer=%s\n---\nNew, %s, Cipher is %s\nVerify return code: %d (%s)\n---\n", nameText(chain[0].RawSubject, ""), nameText(chain[0].RawIssuer, ""),
		strings.Replace(tls.VersionName(st.Version), "TLS 1.", "TLSv1.", 1), tls.CipherSuiteName(st.CipherSuite), n, text)
	s.hc.Stdout.Write(out.Bytes())
	io.Copy(t, stdinOf(s.hc))
	if s.has("ign_eof") {
		io.Copy(s.hc.Stdout, t)
	}
	fmt.Fprintln(s.hc.Stderr, "DONE")
	return nil
}
