package main

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"net"
	"slices"
	"strconv"
	"strings"
	"time"
)

// The names, the configuration file, the extensions and the text output of
// openssl.go.

// sslAttributes are the parts of a name.
var sslAttributes = []struct {
	short, long string
	oid         asn1.ObjectIdentifier
}{
	{"CN", "commonName", asn1.ObjectIdentifier{2, 5, 4, 3}},
	{"SN", "surname", asn1.ObjectIdentifier{2, 5, 4, 4}},
	{"serialNumber", "serialNumber", asn1.ObjectIdentifier{2, 5, 4, 5}},
	{"C", "countryName", asn1.ObjectIdentifier{2, 5, 4, 6}},
	{"L", "localityName", asn1.ObjectIdentifier{2, 5, 4, 7}},
	{"ST", "stateOrProvinceName", asn1.ObjectIdentifier{2, 5, 4, 8}},
	{"street", "streetAddress", asn1.ObjectIdentifier{2, 5, 4, 9}},
	{"O", "organizationName", asn1.ObjectIdentifier{2, 5, 4, 10}},
	{"OU", "organizationalUnitName", asn1.ObjectIdentifier{2, 5, 4, 11}},
	{"title", "title", asn1.ObjectIdentifier{2, 5, 4, 12}},
	{"GN", "givenName", asn1.ObjectIdentifier{2, 5, 4, 42}},
	{"UID", "userId", asn1.ObjectIdentifier{0, 9, 2342, 19200300, 100, 1, 1}},
	{"DC", "domainComponent", asn1.ObjectIdentifier{0, 9, 2342, 19200300, 100, 1, 25}},
	{"emailAddress", "emailAddress", asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 1}},
}

// attribute is one part of a name; false if OpenSSL does not know its type.
func attribute(name, value string) (pkix.AttributeTypeAndValue, bool) {
	for _, a := range sslAttributes {
		if name != a.short && name != a.long {
			continue
		}
		tag := asn1.TagUTF8String
		switch a.short {
		case "C", "serialNumber":
			tag = asn1.TagPrintableString
		case "emailAddress", "DC":
			tag = asn1.TagIA5String
		}
		return pkix.AttributeTypeAndValue{Type: a.oid, Value: asn1.RawValue{Tag: tag, Bytes: []byte(value)}}, true
	}
	return pkix.AttributeTypeAndValue{}, false
}

// subject is the name of -subj or of the configuration file, in DER.
func (s *ssl) subject(conf *sslConf) ([]byte, error) {
	var name pkix.RDNSequence
	add := func(k, v string, join bool) {
		a, ok := attribute(k, v)
		if !ok {
			fmt.Fprintf(s.hc.Stderr, "req: Skipping unknown subject name attribute \"%s\"\n", k)
		} else if v == "" {
			fmt.Fprintf(s.hc.Stderr, "req: No value provided for subject name attribute \"%s\", skipped\n", k)
		} else if join && len(name) > 0 {
			name[len(name)-1] = append(name[len(name)-1], a)
		} else {
			name = append(name, pkix.RelativeDistinguishedNameSET{a})
		}
	}
	if s.has("subj") {
		subj := s.opt("subj")
		if !strings.HasPrefix(subj, "/") {
			return nil, fmt.Errorf("subject name is expected to be in the format /type0=value0/type1=value1/type2=... where characters may be escaped by \\. This name is not in that format: '%s'", subj)
		}
		var part strings.Builder
		join := false
		flush := func() error {
			p := part.String()
			part.Reset()
			if p == "" {
				return nil
			}
			k, v, ok := strings.Cut(p, "=")
			if !ok {
				return fmt.Errorf("Missing '=' after RDN type string '%s' in subject name string", k)
			}
			add(strings.TrimSpace(k), v, join)
			return nil
		}
		for i := 1; i < len(subj); i++ {
			switch c := subj[i]; {
			case c == '\\' && i+1 < len(subj):
				i++
				part.WriteByte(subj[i])
			case c == '/' || c == '+' && strings.Contains(part.String(), "="):
				if err := flush(); err != nil {
					return nil, err
				}
				join = c == '+'
			default:
				part.WriteByte(c)
			}
		}
		if err := flush(); err != nil {
			return nil, err
		}
		return asn1.Marshal(name)
	}
	section := conf.get("req", "distinguished_name")
	if section != "" {
		lines, err := conf.section(section)
		if err != nil {
			return nil, err
		}
		ask := conf.get("req", "prompt") != "no"
		for _, l := range lines {
			k, v := l.name, l.value
			if ask { // the values are questions, their answers have defaults
				var ok bool
				if k, ok = strings.CutSuffix(k, "_default"); !ok {
					continue
				}
			}
			if i := strings.IndexByte(k, '.'); i >= 0 { // 0.organizationName, OU.1
				if _, err := strconv.Atoi(k[:i]); err == nil {
					k = k[i+1:]
				} else {
					k = k[:i]
				}
			}
			add(k, v, false)
		}
	}
	if len(name) == 0 {
		return nil, errors.New("no subject: this terminal does not ask for it, add -subj /CN=<name>")
	}
	return asn1.Marshal(name)
}

// nameText is a name as OpenSSL 3.2 and later show it. With -nameopt RFC2253 it
// is in the reverse order and without spaces.
func nameText(der []byte, opt string) string {
	var name pkix.RDNSequence
	if _, err := asn1.Unmarshal(der, &name); err != nil {
		return ""
	}
	sep, reverse := ", ", false
	switch strings.ToLower(opt) {
	case "rfc2253":
		sep, reverse = ",", true
	case "multiline":
		var out strings.Builder
		for _, set := range name {
			for _, a := range set {
				fmt.Fprintf(&out, "\n    %-26s= %v", attributeName(a.Type, true), a.Value)
			}
		}
		return out.String()
	}
	var sets []string
	for _, set := range name {
		var parts []string
		for _, a := range set {
			v := fmt.Sprint(a.Value)
			if reverse {
				v = strings.NewReplacer(`\`, `\\`, ",", `\,`, "+", `\+`, `"`, `\"`, "<", `\<`, ">", `\>`, ";", `\;`).Replace(v)
			} else if strings.ContainsAny(v, `,+"\<>;`) {
				v = `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(v) + `"`
			}
			parts = append(parts, attributeName(a.Type, false)+"="+v)
		}
		sets = append(sets, strings.Join(parts, map[bool]string{true: "+", false: " + "}[reverse]))
	}
	if reverse {
		slices.Reverse(sets)
	}
	return strings.Join(sets, sep)
}

func attributeName(oid asn1.ObjectIdentifier, long bool) string {
	for _, a := range sslAttributes {
		if a.oid.Equal(oid) {
			if long {
				return a.long
			}
			return a.short
		}
	}
	return oid.String()
}

type confLine struct{ name, value string }

// sslConf is a configuration file of OpenSSL: sections of name = value.
type sslConf struct {
	sections map[string][]confLine
}

func (s *ssl) config(name string) (*sslConf, error) {
	c := &sslConf{sections: map[string][]confLine{}}
	if name == "" {
		return c, nil
	}
	b, err := s.read(name, "configuration")
	if err != nil {
		return nil, err
	}
	return c, c.parse(string(b), func(k string) string { return s.hc.Env.Get(k).String() })
}

func (c *sslConf) parse(text string, env func(string) string) error {
	section := ""
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\\\n", "")
	for i, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || line[0] == '#' || line[0] == ';' || line[0] == '.' {
			continue
		}
		if line[0] == '[' {
			end := strings.IndexByte(line, ']')
			if end < 0 {
				return fmt.Errorf("missing close square bracket on line %d", i+1)
			}
			section = strings.TrimSpace(line[1:end])
			c.sections[section] = slices.Clip(c.sections[section])
			continue
		}
		name, value, ok := strings.Cut(line, "=")
		if !ok {
			return fmt.Errorf("missing equal sign on line %d", i+1)
		}
		c.sections[section] = append(c.sections[section], confLine{strings.TrimSpace(name), c.value(section, value, env)})
	}
	return nil
}

// value takes the quotes, the comment and the variables out of a value: $name,
// ${name}, $section::name and $ENV::name.
func (c *sslConf) value(section, text string, env func(string) string) string {
	var out strings.Builder
	var quote byte
	text = strings.TrimSpace(text)
	for i := 0; i < len(text); i++ {
		switch b := text[i]; {
		case quote != 0 && b == quote:
			quote = 0
		case quote != 0:
			out.WriteByte(b)
		case b == '"' || b == '\'':
			quote = b
		case b == '#':
			return strings.TrimSpace(out.String())
		case b == '\\' && i+1 < len(text):
			i++
			out.WriteByte(text[i])
		case b == '$':
			rest := text[i+1:]
			closing := map[bool]string{true: "}", false: ")"}[strings.HasPrefix(rest, "{")]
			var name string
			if strings.HasPrefix(rest, "{") || strings.HasPrefix(rest, "(") {
				name, _, _ = strings.Cut(rest[1:], closing)
				i += len(name) + 2
			} else {
				n := 0
				for n < len(rest) && (rest[n] == '_' || rest[n] == ':' || rest[n] >= '0' && rest[n] <= '9' || rest[n]|0x20 >= 'a' && rest[n]|0x20 <= 'z') {
					n++
				}
				name = rest[:n]
				i += n
			}
			from := section
			if s, n, ok := strings.Cut(name, "::"); ok {
				from, name = s, n
			}
			if from == "ENV" {
				out.WriteString(env(name))
			} else {
				out.WriteString(c.get(from, name))
			}
		default:
			out.WriteByte(b)
		}
	}
	return strings.TrimSpace(out.String())
}

// get is a value of a section, or of the lines before all sections.
func (c *sslConf) get(section, name string) string {
	for _, s := range []string{section, "default", ""} {
		for _, l := range slices.Backward(c.sections[s]) {
			if l.name == name {
				return l.value
			}
		}
	}
	return ""
}

func (c *sslConf) section(name string) ([]confLine, error) {
	if l, ok := c.sections[name]; ok || name == "" {
		return l, nil
	}
	return nil, fmt.Errorf("Error checking extension section %s: there is no [ %s ]", name, name)
}

var (
	oidSKI       = asn1.ObjectIdentifier{2, 5, 29, 14}
	oidKeyUsage  = asn1.ObjectIdentifier{2, 5, 29, 15}
	oidSAN       = asn1.ObjectIdentifier{2, 5, 29, 17}
	oidBasic     = asn1.ObjectIdentifier{2, 5, 29, 19}
	oidAKI       = asn1.ObjectIdentifier{2, 5, 29, 35}
	oidExtUsage  = asn1.ObjectIdentifier{2, 5, 29, 37}
	oidNSComment = asn1.ObjectIdentifier{2, 16, 840, 1, 113730, 1, 13}
)

// sslExtensions are the extensions that a configuration can have.
var sslExtensions = []struct {
	name, title string
	oid         asn1.ObjectIdentifier
}{
	{"subjectKeyIdentifier", "X509v3 Subject Key Identifier", oidSKI},
	{"keyUsage", "X509v3 Key Usage", oidKeyUsage},
	{"subjectAltName", "X509v3 Subject Alternative Name", oidSAN},
	{"basicConstraints", "X509v3 Basic Constraints", oidBasic},
	{"authorityKeyIdentifier", "X509v3 Authority Key Identifier", oidAKI},
	{"extendedKeyUsage", "X509v3 Extended Key Usage", oidExtUsage},
	{"nsComment", "Netscape Comment", oidNSComment},
}

var sslKeyUsages = []struct{ name, title string }{
	{"digitalSignature", "Digital Signature"}, {"nonRepudiation", "Non Repudiation"}, {"keyEncipherment", "Key Encipherment"},
	{"dataEncipherment", "Data Encipherment"}, {"keyAgreement", "Key Agreement"}, {"keyCertSign", "Certificate Sign"},
	{"cRLSign", "CRL Sign"}, {"encipherOnly", "Encipher Only"}, {"decipherOnly", "Decipher Only"},
}

var sslExtUsages = []struct {
	name, title string
	oid         asn1.ObjectIdentifier
}{
	{"serverAuth", "TLS Web Server Authentication", asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 1}},
	{"clientAuth", "TLS Web Client Authentication", asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 2}},
	{"codeSigning", "Code Signing", asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 3}},
	{"emailProtection", "E-mail Protection", asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 4}},
	{"timeStamping", "Time Stamping", asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 8}},
	{"OCSPSigning", "OCSP Signing", asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 3, 9}},
	{"anyExtendedKeyUsage", "Any Extended Key Usage", asn1.ObjectIdentifier{2, 5, 29, 37, 0}},
}

type basicConstraints struct {
	IsCA    bool `asn1:"optional"`
	PathLen int  `asn1:"optional,default:-1"`
}

type authorityKeyID struct {
	ID     []byte        `asn1:"optional,tag:0"`
	Issuer asn1.RawValue `asn1:"optional,tag:1"`
	Serial *big.Int      `asn1:"optional,tag:2"`
}

// extensions makes the extensions of the lines of a configuration, for a
// certificate with this public key. Without an issuer it is its own.
func (c *sslConf) extensions(lines []confLine, public any, issuer *x509.Certificate) ([]pkix.Extension, error) {
	var out []pkix.Extension
	for _, l := range lines {
		if raw, ok := strings.CutPrefix(l.name, "\x00"); ok { // copied
			b := []byte(l.value)
			for _, x := range sslExtensions {
				if x.name == raw {
					out = append(out, pkix.Extension{Id: x.oid, Critical: b[0] == 1, Value: b[1:]})
				}
			}
			continue
		}
		value, critical := strings.CutPrefix(strings.ReplaceAll(l.value, " ", ""), "critical,")
		e := pkix.Extension{Critical: critical}
		for _, x := range sslExtensions {
			if x.name == l.name {
				e.Id = x.oid
			}
		}
		var words []string
		if value != "" {
			words = strings.Split(value, ",")
		}
		bad := func(what string) error {
			return fmt.Errorf("Error in extension: name=%s, value=%s: %s", l.name, l.value, what)
		}
		var err error
		switch l.name {
		case "basicConstraints":
			b := basicConstraints{PathLen: -1}
			for _, w := range words {
				k, v, _ := strings.Cut(w, ":")
				switch {
				case k == "CA":
					b.IsCA = strings.EqualFold(v, "true") || strings.EqualFold(v, "yes")
				case k == "pathlen":
					if b.PathLen, err = strconv.Atoi(v); err != nil {
						return nil, bad("bad pathlen")
					}
				default:
					return nil, bad("invalid name " + k)
				}
			}
			e.Value, err = asn1.Marshal(b)
		case "keyUsage":
			var bits [2]byte
			last := 0
			for _, w := range words {
				i := slices.IndexFunc(sslKeyUsages, func(u struct{ name, title string }) bool { return u.name == w || u.title == w })
				if w == "contentCommitment" {
					i = 1
				}
				if i < 0 {
					return nil, bad("unknown bit string argument " + w)
				}
				bits[i/8] |= 0x80 >> (i % 8)
				last = max(last, i)
			}
			e.Value, err = asn1.Marshal(asn1.BitString{Bytes: bits[:last/8+1], BitLength: last + 1})
		case "extendedKeyUsage":
			var oids []asn1.ObjectIdentifier
			for _, w := range words {
				oid := parseOID(w)
				for _, u := range sslExtUsages {
					if u.name == w {
						oid = u.oid
					}
				}
				if oid == nil {
					return nil, bad("invalid object identifier " + w)
				}
				oids = append(oids, oid)
			}
			e.Value, err = asn1.Marshal(oids)
		case "subjectAltName":
			var names []asn1.RawValue
			var all []confLine
			for _, w := range words {
				if section, ok := strings.CutPrefix(w, "@"); ok {
					more, err := c.section(section)
					if err != nil {
						return nil, err
					}
					all = append(all, more...)
				} else {
					k, v, _ := strings.Cut(w, ":")
					all = append(all, confLine{k, v})
				}
			}
			for _, n := range all {
				kind, _, _ := strings.Cut(n.name, ".") // DNS.1
				v := asn1.RawValue{Class: asn1.ClassContextSpecific, Bytes: []byte(n.value)}
				switch kind {
				case "email":
					v.Tag = 1
				case "DNS":
					v.Tag = 2
				case "URI":
					v.Tag = 6
				case "IP":
					ip := net.ParseIP(n.value)
					if ip == nil {
						return nil, bad("bad ip address " + n.value)
					}
					if v.Tag, v.Bytes = 7, ip; ip.To4() != nil {
						v.Bytes = ip.To4()
					}
				default:
					return nil, bad("unsupported option " + kind)
				}
				names = append(names, v)
			}
			e.Value, err = asn1.Marshal(names)
		case "subjectKeyIdentifier":
			if value == "none" {
				continue
			}
			id := keyID(public)
			if value != "hash" {
				if id, err = hex.DecodeString(strings.ReplaceAll(value, ":", "")); err != nil {
					return nil, bad("illegal hex digit")
				}
			}
			e.Value, err = asn1.Marshal(id)
		case "authorityKeyIdentifier":
			var a authorityKeyID
			for _, w := range words {
				switch w, always, _ := strings.Cut(w, ":"); {
				case w == "keyid" && issuer != nil:
					if a.ID = issuer.SubjectKeyId; a.ID == nil {
						a.ID = keyID(issuer.PublicKey)
					}
				case w == "keyid":
					a.ID = keyID(public)
				case w == "issuer" && issuer != nil && (always != "" || a.ID == nil):
					name, _ := asn1.Marshal(asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 4, IsCompound: true, Bytes: issuer.RawIssuer})
					a.Issuer = asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 1, IsCompound: true, Bytes: name}
					a.Serial = issuer.SerialNumber
				case w != "issuer" && w != "none":
					return nil, bad("unknown option " + w)
				}
			}
			if a.ID == nil && a.Serial == nil {
				continue
			}
			e.Value, err = asn1.Marshal(a)
		case "nsComment":
			e.Value, err = asn1.MarshalWithParams(l.value, "ia5")
		default:
			return nil, bad("this extension is not supported here")
		}
		if err != nil {
			return nil, bad(err.Error())
		}
		out = append(out, e)
	}
	return out, nil
}

// copied are the extensions of a request that lines does not have, for
// -copy_extensions.
func copied(exts []pkix.Extension, lines []confLine) (out []confLine) {
	for _, e := range exts {
		for _, x := range sslExtensions {
			if x.oid.Equal(e.Id) && !slices.ContainsFunc(lines, func(l confLine) bool { return l.name == x.name }) {
				critical := "\x00"
				if e.Critical {
					critical = "\x01"
				}
				out = append(out, confLine{"\x00" + x.name, critical + string(e.Value)})
			}
		}
	}
	return out
}

func parseOID(s string) asn1.ObjectIdentifier {
	var oid asn1.ObjectIdentifier
	for _, p := range strings.Split(s, ".") {
		n, err := strconv.Atoi(p)
		if err != nil {
			return nil
		}
		oid = append(oid, n)
	}
	if len(oid) < 2 {
		return nil
	}
	return oid
}

// keyID is the SHA-1 of the bits of a public key.
func keyID(public any) []byte {
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return nil
	}
	var info struct {
		Algorithm pkix.AlgorithmIdentifier
		Key       asn1.BitString
	}
	if _, err := asn1.Unmarshal(der, &info); err != nil {
		return nil
	}
	sum := sha1.Sum(info.Key.Bytes)
	return sum[:]
}

func sslTime(t time.Time) string { return t.UTC().Format("Jan _2 15:04:05 2006 GMT") }

func colons(b []byte) string {
	return strings.ReplaceAll(fmt.Sprintf("% X", b), " ", ":")
}

// serialText is a number in whole bytes.
func serialText(n *big.Int) string {
	s := fmt.Sprintf("%X", n)
	if len(s)%2 == 1 {
		s = "0" + s
	}
	return s
}

// dump writes bytes in lines of n.
func dump(out *bytes.Buffer, b []byte, n int, indent string) {
	for len(b) > 0 {
		k := min(n, len(b))
		end := ":"
		if k == len(b) {
			end = ""
		}
		out.WriteString(indent + strings.ToLower(colons(b[:k])) + end + "\n")
		b = b[k:]
	}
}

// number is the bytes of a positive integer in DER.
func number(n *big.Int) []byte {
	b := n.Bytes()
	if len(b) == 0 || b[0]&0x80 != 0 {
		b = append([]byte{0}, b...)
	}
	return b
}

func curveText(out *bytes.Buffer, k *ecdsa.PublicKey, indent string) {
	name := map[string]string{"P-224": "secp224r1", "P-256": "prime256v1", "P-384": "secp384r1", "P-521": "secp521r1"}[k.Curve.Params().Name]
	fmt.Fprintf(out, "%sASN1 OID: %s\n%sNIST CURVE: %s\n", indent, name, indent, k.Curve.Params().Name)
}

func publicText(pub any, indent string) []byte {
	var out bytes.Buffer
	switch k := pub.(type) {
	case *rsa.PublicKey:
		fmt.Fprintf(&out, "%sPublic-Key: (%d bit)\n%sModulus:\n", indent, k.N.BitLen(), indent)
		dump(&out, number(k.N), 15, indent+"    ")
		fmt.Fprintf(&out, "%sExponent: %d (0x%x)\n", indent, k.E, k.E)
	case *ecdsa.PublicKey:
		fmt.Fprintf(&out, "%sPublic-Key: (%d bit)\n%spub:\n", indent, k.Curve.Params().BitSize, indent)
		b, _ := k.Bytes()
		dump(&out, b, 15, indent+"    ")
		curveText(&out, k, indent)
	case ed25519.PublicKey:
		fmt.Fprintf(&out, "%sED25519 Public-Key:\n%spub:\n", indent, indent)
		dump(&out, k, 15, indent+"    ")
	}
	return out.Bytes()
}

func privateText(k crypto.Signer) []byte {
	var out bytes.Buffer
	switch k := k.(type) {
	case *rsa.PrivateKey:
		fmt.Fprintf(&out, "Private-Key: (%d bit, %d primes)\nmodulus:\n", k.N.BitLen(), len(k.Primes))
		dump(&out, number(k.N), 15, "    ")
		fmt.Fprintf(&out, "publicExponent: %d (0x%x)\n", k.E, k.E)
		for _, n := range []struct {
			name string
			n    *big.Int
		}{{"privateExponent", k.D}, {"prime1", k.Primes[0]}, {"prime2", k.Primes[1]}, {"exponent1", k.Precomputed.Dp}, {"exponent2", k.Precomputed.Dq}, {"coefficient", k.Precomputed.Qinv}} {
			out.WriteString(n.name + ":\n")
			dump(&out, number(n.n), 15, "    ")
		}
	case *ecdsa.PrivateKey:
		fmt.Fprintf(&out, "Private-Key: (%d bit)\npriv:\n", k.Curve.Params().BitSize)
		b, _ := k.Bytes()
		dump(&out, b, 15, "    ")
		out.WriteString("pub:\n")
		b, _ = k.PublicKey.Bytes()
		dump(&out, b, 15, "    ")
		curveText(&out, &k.PublicKey, "")
	case ed25519.PrivateKey:
		out.WriteString("ED25519 Private-Key:\npriv:\n")
		dump(&out, k.Seed(), 15, "    ")
		out.WriteString("pub:\n")
		dump(&out, k.Public().(ed25519.PublicKey), 15, "    ")
	}
	return out.Bytes()
}

var sslSignatures = map[x509.SignatureAlgorithm]string{
	x509.MD5WithRSA: "md5WithRSAEncryption", x509.SHA1WithRSA: "sha1WithRSAEncryption", x509.SHA256WithRSA: "sha256WithRSAEncryption",
	x509.SHA384WithRSA: "sha384WithRSAEncryption", x509.SHA512WithRSA: "sha512WithRSAEncryption",
	x509.SHA256WithRSAPSS: "rsassaPss", x509.SHA384WithRSAPSS: "rsassaPss", x509.SHA512WithRSAPSS: "rsassaPss",
	x509.ECDSAWithSHA1: "ecdsa-with-SHA1", x509.ECDSAWithSHA256: "ecdsa-with-SHA256", x509.ECDSAWithSHA384: "ecdsa-with-SHA384", x509.ECDSAWithSHA512: "ecdsa-with-SHA512",
	x509.PureEd25519: "ED25519",
}

func keyInfoText(out *bytes.Buffer, pub any) {
	name := "ED25519"
	switch pub.(type) {
	case *rsa.PublicKey:
		name = "rsaEncryption"
	case *ecdsa.PublicKey:
		name = "id-ecPublicKey"
	}
	fmt.Fprintf(out, "        Subject Public Key Info:\n            Public Key Algorithm: %s\n", name)
	out.Write(publicText(pub, "                "))
}

func signatureText(out *bytes.Buffer, a x509.SignatureAlgorithm, sig []byte) {
	fmt.Fprintf(out, "    Signature Algorithm: %s\n    Signature Value:\n", sslSignatures[a])
	dump(out, sig, 18, "        ")
}

func certificateText(c *x509.Certificate) []byte {
	var out bytes.Buffer
	fmt.Fprintf(&out, "Certificate:\n    Data:\n        Version: %d (0x%x)\n        Serial Number:", c.Version, c.Version-1)
	if c.SerialNumber.IsInt64() {
		fmt.Fprintf(&out, " %d (0x%x)\n", c.SerialNumber, c.SerialNumber)
	} else {
		b, _ := hex.DecodeString(serialText(c.SerialNumber))
		fmt.Fprintf(&out, "\n            %s\n", strings.ToLower(colons(b)))
	}
	fmt.Fprintf(&out, "        Signature Algorithm: %s\n        Issuer: %s\n        Validity\n            Not Before: %s\n            Not After : %s\n        Subject: %s\n",
		sslSignatures[c.SignatureAlgorithm], nameText(c.RawIssuer, ""), sslTime(c.NotBefore), sslTime(c.NotAfter), nameText(c.RawSubject, ""))
	keyInfoText(&out, c.PublicKey)
	if len(c.Extensions) > 0 {
		out.WriteString("        X509v3 extensions:\n")
		for _, e := range c.Extensions {
			extensionText(&out, e, "            ")
		}
	}
	signatureText(&out, c.SignatureAlgorithm, c.Signature)
	return out.Bytes()
}

func requestText(r *x509.CertificateRequest) []byte {
	var out bytes.Buffer
	fmt.Fprintf(&out, "Certificate Request:\n    Data:\n        Version: 1 (0x0)\n        Subject: %s\n", nameText(r.RawSubject, ""))
	keyInfoText(&out, r.PublicKey)
	out.WriteString("        Attributes:\n")
	if len(r.Extensions) == 0 {
		out.WriteString("            (none)\n")
	} else {
		out.WriteString("            Requested Extensions:\n")
		for _, e := range r.Extensions {
			extensionText(&out, e, "                ")
		}
	}
	signatureText(&out, r.SignatureAlgorithm, r.Signature)
	return out.Bytes()
}

func extensionText(out *bytes.Buffer, e pkix.Extension, indent string) {
	title := e.Id.String()
	for _, x := range sslExtensions {
		if x.oid.Equal(e.Id) {
			title = x.title
		}
	}
	critical := ""
	if e.Critical {
		critical = "critical"
	}
	fmt.Fprintf(out, "%s%s: %s\n", indent, title, critical)
	for _, l := range extensionValue(e) {
		fmt.Fprintf(out, "%s    %s\n", indent, l)
	}
}

// namedExtensions are the ones of -ext subjectAltName,keyUsage.
func namedExtensions(exts []pkix.Extension, names string) ([]byte, error) {
	var out bytes.Buffer
	for _, name := range strings.Split(names, ",") {
		i := slices.IndexFunc(sslExtensions, func(x struct {
			name, title string
			oid         asn1.ObjectIdentifier
		}) bool {
			return x.name == strings.TrimSpace(name)
		})
		if i < 0 {
			return nil, fmt.Errorf("Unknown extension %s", name)
		}
		for _, e := range exts {
			if e.Id.Equal(sslExtensions[i].oid) {
				extensionText(&out, e, "")
			}
		}
	}
	if out.Len() == 0 {
		return []byte("No extensions matching " + names + "\n"), nil
	}
	return out.Bytes(), nil
}

func generalNames(b []byte) []string {
	var names []asn1.RawValue
	for len(b) > 0 {
		var v asn1.RawValue
		rest, err := asn1.Unmarshal(b, &v)
		if err != nil {
			break
		}
		names, b = append(names, v), rest
	}
	var out []string
	for _, n := range names {
		switch n.Tag {
		case 1:
			out = append(out, "email:"+string(n.Bytes))
		case 2:
			out = append(out, "DNS:"+string(n.Bytes))
		case 4:
			out = append(out, "DirName:/"+strings.ReplaceAll(nameText(n.Bytes, ""), ", ", "/"))
		case 6:
			out = append(out, "URI:"+string(n.Bytes))
		case 7:
			out = append(out, "IP Address:"+net.IP(n.Bytes).String())
		default:
			out = append(out, "<unsupported>")
		}
	}
	return out
}

func extensionValue(e pkix.Extension) []string {
	switch {
	case e.Id.Equal(oidSKI):
		var id []byte
		if _, err := asn1.Unmarshal(e.Value, &id); err == nil {
			return []string{colons(id)}
		}
	case e.Id.Equal(oidAKI):
		var a authorityKeyID
		if _, err := asn1.Unmarshal(e.Value, &a); err == nil {
			if a.Serial == nil {
				return []string{colons(a.ID)}
			}
			var out []string
			if a.ID != nil {
				out = append(out, "keyid:"+colons(a.ID))
			}
			b, _ := hex.DecodeString(serialText(a.Serial))
			return append(append(out, generalNames(a.Issuer.Bytes)...), "serial:"+colons(b))
		}
	case e.Id.Equal(oidBasic):
		b := basicConstraints{PathLen: -1}
		if _, err := asn1.Unmarshal(e.Value, &b); err == nil {
			s := "CA:" + strings.ToUpper(strconv.FormatBool(b.IsCA))
			if b.PathLen >= 0 {
				s += ", pathlen:" + strconv.Itoa(b.PathLen)
			}
			return []string{s}
		}
	case e.Id.Equal(oidKeyUsage):
		var bits asn1.BitString
		if _, err := asn1.Unmarshal(e.Value, &bits); err == nil {
			var out []string
			for i, u := range sslKeyUsages {
				if bits.At(i) == 1 {
					out = append(out, u.title)
				}
			}
			return []string{strings.Join(out, ", ")}
		}
	case e.Id.Equal(oidExtUsage):
		var oids []asn1.ObjectIdentifier
		if _, err := asn1.Unmarshal(e.Value, &oids); err == nil {
			var out []string
			for _, oid := range oids {
				name := oid.String()
				for _, u := range sslExtUsages {
					if u.oid.Equal(oid) {
						name = u.title
					}
				}
				out = append(out, name)
			}
			return []string{strings.Join(out, ", ")}
		}
	case e.Id.Equal(oidSAN):
		var v asn1.RawValue
		if _, err := asn1.Unmarshal(e.Value, &v); err == nil {
			return []string{strings.Join(generalNames(v.Bytes), ", ")}
		}
	case e.Id.Equal(oidNSComment):
		var s string
		if _, err := asn1.Unmarshal(e.Value, &s); err == nil {
			return []string{s}
		}
	}
	var out bytes.Buffer
	dump(&out, e.Value, 16, "")
	return strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
}
