package index

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// The index of a layer: the tar without the data of its files, and places in
// the gzip file where unpacking can start. With it, a page unpacks any part of
// the layer after one range request for a piece of the blob, with the
// DecompressionStream of the browser.
//
// gzip can only be read from its start, because a deflate block refers to the
// 32 KiB before it and begins at any bit. So each place comes with a prelude
// and a tail, a few bytes of deflate that make a stream of its own from the
// blob between two places a and b:
//
//	prelude of a | blob[a.start:b.end] | tail of b
//
// The prelude unpacks to the 32 KiB (skip) before the place, then fills up to
// the right bit with an empty block. The tail has the bits of the last byte
// that belong to the part, and an empty last block.
//
// The head file is gzip of a line of JSON (head) and the tar without data. The
// preludes are a file of their own: a page needs only a few.

// errNoIndex is a layer that a page has to pull as a whole.
var errNoIndex = errors.New("no index")

const version = 1

type head struct {
	Version int    `json:"version"`
	Size    int64  `json:"size"` // of the tar
	Places  []spot `json:"places"`
}

// spot is a place, as an array of numbers in JSON.
type spot struct {
	out         int64 // offset in the tar
	start       int64 // in the blob, of a part that begins here
	end         int64 // in the blob, of a part that ends here
	prelude     int64 // offset in the file of the preludes
	preludeSize int
	skip        int    // bytes of output that the prelude makes
	tail        uint32 // up to 3 bytes, the first one in the low bits
	tailSize    int
}

func (s spot) MarshalJSON() ([]byte, error) {
	return json.Marshal([]int64{s.out, s.start, s.end, s.prelude, int64(s.preludeSize), int64(s.skip), int64(s.tail), int64(s.tailSize)})
}

// build reads the gzip file of a layer and writes its index. A new place comes
// after span bytes of the blob.
func build(blob io.Reader, span int64, headFile, preludes io.Writer) error {
	r := bufio.NewReaderSize(blob, 1<<20)
	n, err := gzipHeader(r)
	if err != nil {
		return err
	}
	var names bytes.Buffer
	tar := &stripper{out: &names}
	f := &inflater{r: r, pos: n, sink: tar.write}
	h := head{Version: version}
	var at int64 // in preludes
	for last := false; ; {
		p := f.place()
		if len(h.Places) == 0 || last || p.offset-h.Places[len(h.Places)-1].start >= span {
			s := spot{out: f.written, start: p.offset, end: p.offset}
			if !last {
				b := prelude(f.out, p)
				if _, err := preludes.Write(b); err != nil {
					return err
				}
				s.prelude, s.preludeSize, s.skip = at, len(b), len(f.out)
				at += int64(len(b))
				if p.used != 0 {
					s.start++ // the prelude has the split byte
				}
				s.tail, s.tailSize = uint32(p.split)&(1<<p.used-1)|3<<p.used, int(p.used+10+7)/8
			} else if p.used != 0 {
				s.end++ // the last block ends the stream itself
			}
			h.Places = append(h.Places, s)
		}
		if last {
			break
		}
		if last, err = f.block(); err != nil {
			return err
		}
	}
	f.take(f.n % 8)
	if _, err := f.take(32); err != nil { // the checksum
		return err
	}
	if _, err := f.take(32); err != nil { // the size
		return err
	}
	if _, err := f.take(1); err == nil {
		return fmt.Errorf("%w: a gzip file of several members", errNoIndex)
	}
	if tar.err != nil {
		return tar.err
	}
	h.Size = f.written
	line, err := json.Marshal(h)
	if err != nil {
		return err
	}
	z, _ := gzip.NewWriterLevel(headFile, gzip.BestCompression)
	z.Write(line)
	z.Write([]byte("\n"))
	z.Write(names.Bytes())
	return z.Close()
}

// gzipHeader skips the header of a gzip file and returns its length.
func gzipHeader(r *bufio.Reader) (int64, error) {
	var h [10]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		return 0, err
	}
	if h[0] != 0x1f || h[1] != 0x8b || h[2] != 8 {
		return 0, fmt.Errorf("%w: not a gzip file", errNoIndex)
	}
	n := int64(len(h))
	if h[3]&4 != 0 {
		var l [2]byte
		if _, err := io.ReadFull(r, l[:]); err != nil {
			return 0, err
		}
		extra := int(binary.LittleEndian.Uint16(l[:]))
		if _, err := r.Discard(extra); err != nil {
			return 0, err
		}
		n += int64(2 + extra)
	}
	for _, flag := range []byte{8, 16} { // name and comment
		if h[3]&flag == 0 {
			continue
		}
		s, err := r.ReadBytes(0)
		if err != nil {
			return 0, err
		}
		n += int64(len(s))
	}
	if h[3]&2 != 0 {
		if _, err := r.Discard(2); err != nil {
			return 0, err
		}
		n += 2
	}
	return n, nil
}

func prelude(window []byte, p place) []byte {
	if len(window) > windowSize {
		window = window[len(window)-windowSize:]
	}
	var b bytes.Buffer
	if len(window) > 0 {
		z, _ := flate.NewWriter(&b, flate.BestCompression)
		z.Write(window)
		z.Flush() // ends at a byte, and not with a last block
	}
	if p.used != 0 {
		pad := emptyBlock(p.used)
		pad[len(pad)-1] |= p.split &^ (1<<p.used - 1)
		b.Write(pad)
	}
	return b.Bytes()
}

// emptyBlock is a deflate block without output whose length is used bits more
// than whole bytes: one with dynamic codes, 93 bits and one for each code of a
// distance.
func emptyBlock(used uint) []byte {
	var b []byte
	n := 0
	put := func(v, count int) { // the low bit first
		for i := range count {
			if n%8 == 0 {
				b = append(b, 0)
			}
			b[n/8] |= byte(v>>i&1) << (n % 8)
			n++
		}
	}
	more := (int(used) + 3) & 7
	put(0, 1) // not the last one
	put(2, 2)
	put(0, 5)
	put(more, 5)
	put(14, 4)
	for i := range 18 {
		// the lengths of the codes: 1 bit for 0 ("0"), 2 for 1 ("10") and 18 ("11")
		put(map[int]int{0: 1, 1: 2, 18: 2}[codeOrder[i]], 3)
	}
	for _, zeros := range []int{138, 118} { // 256 literals without a code
		put(3, 2)
		put(zeros-11, 7)
	}
	put(1, 2) // the end of the block: 1 bit
	put(0, 1+more)
	put(0, 1)
	return b
}

// stripper writes a tar without the data of its files.
type stripper struct {
	out  *bytes.Buffer
	hdr  []byte
	skip int64 // bytes of data still to come
	keep bool  // it belongs to a header
	size int64 // of the next file, from a pax header
	pax  []byte
	paxs bool
	done bool
	err  error
}

func (t *stripper) write(b []byte) error {
	for len(b) > 0 && !t.done {
		if t.skip > 0 {
			n := min(t.skip, int64(len(b)))
			if t.keep {
				t.out.Write(b[:n])
				if t.paxs {
					t.pax = append(t.pax, b[:n]...)
				}
			}
			t.skip -= n
			b = b[n:]
			if t.skip == 0 && t.paxs {
				t.size = paxSize(t.pax)
				t.pax, t.paxs = nil, false
			}
			continue
		}
		n := min(512-len(t.hdr), len(b))
		t.hdr = append(t.hdr, b[:n]...)
		b = b[n:]
		if len(t.hdr) == 512 {
			t.header()
			t.hdr = t.hdr[:0]
		}
	}
	return t.err
}

func (t *stripper) header() {
	t.out.Write(t.hdr)
	if t.hdr[0] == 0 && bytes.Count(t.hdr, []byte{0}) == 512 {
		t.done = true
		return
	}
	size, err := tarNumber(t.hdr[124:136])
	if err != nil {
		t.err = fmt.Errorf("%w: %v", errNoIndex, err)
		return
	}
	kind := t.hdr[156]
	t.keep, t.paxs = strings.ContainsRune("LKxg", rune(kind)), kind == 'x'
	if !t.keep {
		if t.size > 0 {
			size = t.size
		}
		t.size = 0
		if strings.ContainsRune("123456", rune(kind)) {
			size = 0 // links and directories have no data
		}
	}
	t.skip = (size + 511) / 512 * 512
}

func tarNumber(b []byte) (int64, error) {
	if b[0]&0x80 != 0 {
		var n int64
		for _, c := range b[1:] {
			n = n<<8 | int64(c)
		}
		return n, nil
	}
	s := strings.Trim(string(b), " \x00")
	if s == "" {
		return 0, nil
	}
	return strconv.ParseInt(s, 8, 64)
}

// paxSize is the size that an extended header has for the next file, or 0.
func paxSize(b []byte) int64 {
	for len(b) > 0 {
		sp := bytes.IndexByte(b, ' ')
		if sp < 0 {
			break
		}
		n, err := strconv.Atoi(string(b[:sp]))
		if err != nil || n <= sp || n > len(b) {
			break
		}
		if v, ok := bytes.CutPrefix(b[sp+1:n], []byte("size=")); ok {
			size, _ := strconv.ParseInt(string(bytes.TrimSuffix(v, []byte("\n"))), 10, 64)
			return size
		}
		b = b[n:]
	}
	return 0
}
