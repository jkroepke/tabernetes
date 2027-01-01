package json

import (
	gojson "encoding/json"
	"fmt"
	"math/rand/v2"
	"reflect"
	"strings"
	"testing"
)

// byteByByte is checkValid as it was before k8s/patch.go: the scanner gets every byte.
func byteByByte(data []byte, scan *scanner) error {
	scan.reset()
	for _, c := range data {
		scan.bytes++
		if scan.step(scan, c) == scanError {
			return scan.err
		}
	}
	if scan.eof() == scanError {
		return scan.err
	}
	return nil
}

func TestPlain(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	edge := "\x00\x01\x1f !\"#%&';<=>?[\\]~\x7f\x80\x81\xa0\xa2\xa6\xbc\xbe\xdc\xff"
	for range 1_000_000 {
		b := []byte(strings.Repeat("a", r.IntN(40)))
		for i := range b {
			if r.IntN(12) == 0 {
				b[i] = edge[r.IntN(len(edge))]
			}
		}
		for _, html := range []bool{false, true} {
			want := 0
			if len(b) >= 8 {
				want = len(b)
				for i, c := range b {
					if c < ' ' || c >= 0x80 || c == '"' || c == '\\' || html && strings.IndexByte("<>&", c) >= 0 {
						want = i
						break
					}
				}
			}
			if got := plain(b, html); got != want {
				t.Fatalf("plain(%q, %v) = %d, want %d", b, html, got, want)
			}
		}
	}
}

// Documents with strings of all kinds, and broken ones: the same values as encoding/json of Go, and
// the same errors at the same place as with every byte through the scanner.
func TestPlainStrings(t *testing.T) {
	r := rand.New(rand.NewPCG(3, 4))
	parts := []string{"a", "zz", "hello world", "the quick brown fox jumps over the lazy dog", `\n`, `\"`, `\\`, `\/`, `\u00e9`, `\ud83d\ude00`, `\ud83d`,
		"ü", "日本", "\xff", "\xe2\x82", "\x7f", "<", "&", " ", "{", ",", `\u12`, `\u12g4`, `\x`, "\x01", "\n", "\x1f"}
	str := func() string {
		var b strings.Builder
		for n := r.IntN(9); n > 0; n-- {
			k := len(parts) - 6 // the last ones are wrong in a string
			if r.IntN(40) == 0 {
				k = len(parts)
			}
			b.WriteString(strings.Repeat(parts[r.IntN(k)], 1+r.IntN(3)))
		}
		return `"` + b.String() + `"`
	}
	var value func(depth int) string
	value = func(depth int) string {
		var list []string
		switch k := r.IntN(6); {
		case k == 0:
			return []string{"1", "-2.5e3", "true", "null", "01"}[r.IntN(21)/5]
		case k < 4 || depth > 4:
			return str()
		case k == 4:
			for n := r.IntN(5); n > 0; n-- {
				list = append(list, value(depth+1))
			}
			return "[" + strings.Join(list, ",") + "]"
		}
		for n := r.IntN(5); n > 0; n-- {
			list = append(list, str()+": "+value(depth+1))
		}
		return "{" + strings.Join(list, ", ") + "}"
	}
	valid := 0
	for range 100_000 {
		doc := []byte(value(0))
		if r.IntN(4) == 0 {
			doc = doc[:r.IntN(len(doc)+1)]
		}
		var s1, s2 scanner
		got, want := checkValid(doc, &s1), byteByByte(doc, &s2)
		if fmt.Sprintf("%#v", got) != fmt.Sprintf("%#v", want) && !reflect.DeepEqual(got, want) {
			t.Fatalf("%q: %v, want %v", doc, got, want)
		}
		if want != nil {
			continue
		}
		valid++
		var a, b any
		if err := Unmarshal(doc, &a); err != nil {
			t.Fatalf("%q: %v", doc, err)
		}
		if err := gojson.Unmarshal(doc, &b); err != nil {
			t.Fatalf("%q: %v", doc, err)
		}
		if !reflect.DeepEqual(a, b) {
			t.Fatalf("%q: %q, want %q", doc, a, b)
		}
		var none struct{} // skip
		if err := Unmarshal([]byte(`{"a":[`+string(doc)+`]}`), &none); err != nil {
			t.Fatalf("%q: %v", doc, err)
		}
	}
	if valid < 50_000 {
		t.Errorf("only %d documents were valid", valid)
	}
}
