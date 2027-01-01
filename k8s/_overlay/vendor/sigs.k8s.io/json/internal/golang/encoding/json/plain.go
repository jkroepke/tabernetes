package json

import (
	"encoding/binary"
	"math/bits"
)

// plain returns how many bytes at the start of b stand for themselves in a JSON string: ASCII, but
// no control characters, quotes and backslashes. With html, it stops at '<', '>' and '&' too. It
// looks at eight at a time and finds none in less. k8s/patch.go gives it to the encoding/json of Go
// as well.
func plain(b []byte, html bool) int {
	if len(b) < 8 {
		return 0
	}
	return plainWords(b, html)
}

func plainWords(b []byte, html bool) int {
	n := 0
	for ; len(b)-n >= 8; n += 8 {
		if m := special(binary.LittleEndian.Uint64(b[n:]), html); m != 0 {
			return n + bits.TrailingZeros64(m)/8
		}
	}
	if n < len(b) { // the last ones, together with some of those before
		n = len(b) - 8
		if m := special(binary.LittleEndian.Uint64(b[n:]), html); m != 0 {
			return n + bits.TrailingZeros64(m)/8
		}
	}
	return len(b)
}

// special sets the highest bit of each byte of x that plain stops at. Only the lowest one is exact:
// the subtractions borrow from the bytes above it.
func special(x uint64, html bool) uint64 {
	const ones = 0x0101010101010101
	m := x | (x - ' '*ones) | (x ^ '"'*ones - ones) | (x ^ '\\'*ones - ones)
	if html {
		m |= (x&^(2*ones) ^ '<'*ones - ones) | (x ^ '&'*ones - ones) // '>' is '<' with the bit 2
	}
	return m & (0x80 * ones)
}
