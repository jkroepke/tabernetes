package index

import (
	"bufio"
	"errors"
	"io"
	"math/bits"
)

// An inflate decoder that says where its blocks begin. compress/flate hides
// that, and an index needs it: a deflate stream can be read from the start of
// a block with the 32 KiB of output before it.

const windowSize = 32 << 10

var errCorrupt = errors.New("corrupt deflate data")

// inflater decodes one deflate stream.
type inflater struct {
	r    *bufio.Reader
	pos  int64 // bytes taken from r
	bits uint64
	n    uint   // bits in bits
	last uint64 // the last bytes of r, the newest one in the low bits

	out     []byte // the last output, at least a window of it
	written int64  // bytes of output in all
	sink    func([]byte) error
	flushed int // of out, what sink has
}

// place is a position between two blocks.
type place struct {
	offset int64 // of the first byte that is not read in full
	used   uint  // bits of that byte that belong to the blocks before
	split  byte  // that byte, if used is not 0
}

func (f *inflater) place() place {
	p := place{offset: f.pos - int64((f.n+7)/8), used: (8 - f.n%8) % 8}
	if p.used != 0 {
		p.split = byte(f.last >> (f.n / 8 * 8))
	}
	return p
}

// need makes sure that there are n bits, or as many as the stream still has.
func (f *inflater) need(n uint) error {
	for f.n < n {
		b, err := f.r.ReadByte()
		if err != nil {
			if errors.Is(err, io.EOF) {
				return io.ErrUnexpectedEOF
			}
			return err
		}
		f.pos++
		f.last = f.last<<8 | uint64(b)
		f.bits |= uint64(b) << f.n
		f.n += 8
	}
	return nil
}

func (f *inflater) take(n uint) (uint, error) {
	if err := f.need(n); err != nil {
		return 0, err
	}
	v := uint(f.bits & (1<<n - 1))
	f.bits >>= n
	f.n -= n
	return v, nil
}

const tableBits = 10

// huffman is a canonical code: a table for the short codes, and the counts
// for the longer ones.
type huffman struct {
	table  [1 << tableBits]uint16 // symbol<<4 | length, 0: longer or none
	count  [16]int
	symbol []uint16
}

func newHuffman(lengths []uint8) (*huffman, error) {
	h := &huffman{symbol: make([]uint16, len(lengths))}
	for _, l := range lengths {
		h.count[l]++
	}
	h.count[0] = 0
	var offs, next [16]int
	left, code := 1, 0
	for l := 1; l < 16; l++ {
		left = left<<1 - h.count[l]
		if left < 0 {
			return nil, errCorrupt
		}
		offs[l] = offs[l-1] + h.count[l-1]
		code = (code + h.count[l-1]) << 1
		next[l] = code
	}
	for s, l := range lengths {
		if l == 0 {
			continue
		}
		h.symbol[offs[l]] = uint16(s)
		offs[l]++
		c := next[l]
		next[l]++
		if l > tableBits {
			continue
		}
		for i := int(bits.Reverse16(uint16(c)) >> (16 - l)); i < 1<<tableBits; i += 1 << l {
			h.table[i] = uint16(s)<<4 | uint16(l)
		}
	}
	return h, nil
}

func (f *inflater) symbol(h *huffman) (int, error) {
	// the end of the stream may have fewer bits than the longest code
	for f.n < 15 {
		b, err := f.r.ReadByte()
		if err != nil {
			break
		}
		f.pos++
		f.last = f.last<<8 | uint64(b)
		f.bits |= uint64(b) << f.n
		f.n += 8
	}
	if e := h.table[f.bits&(1<<tableBits-1)]; e != 0 && uint(e&15) <= f.n {
		f.bits >>= e & 15
		f.n -= uint(e & 15)
		return int(e >> 4), nil
	}
	code, first, index := 0, 0, 0
	for l := uint(1); l < 16; l++ {
		if l > f.n {
			return 0, io.ErrUnexpectedEOF
		}
		code |= int(f.bits>>(l-1)) & 1
		if code-h.count[l] < first {
			f.bits >>= l
			f.n -= l
			return int(h.symbol[index+code-first]), nil
		}
		index += h.count[l]
		first = (first + h.count[l]) << 1
		code <<= 1
	}
	return 0, errCorrupt
}

var (
	lengthBase  = [...]int{3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258}
	lengthExtra = [...]uint{0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0}
	distBase    = [...]int{1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577}
	distExtra   = [...]uint{0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13}
	codeOrder   = [...]int{16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15}
)

func fixedCodes() (*huffman, *huffman) {
	l := make([]uint8, 288)
	for i := range l {
		switch {
		case i < 144:
			l[i] = 8
		case i < 256:
			l[i] = 9
		case i < 280:
			l[i] = 7
		default:
			l[i] = 8
		}
	}
	d := make([]uint8, 30)
	for i := range d {
		d[i] = 5
	}
	lit, _ := newHuffman(l)
	dist, _ := newHuffman(d)
	return lit, dist
}

func (f *inflater) dynamicCodes() (*huffman, *huffman, error) {
	v, err := f.take(14)
	if err != nil {
		return nil, nil, err
	}
	nlen, ndist, ncode := int(v&31)+257, int(v>>5&31)+1, int(v>>10)+4
	if nlen > 286 || ndist > 30 {
		return nil, nil, errCorrupt
	}
	var cl [19]uint8
	for i := range ncode {
		b, err := f.take(3)
		if err != nil {
			return nil, nil, err
		}
		cl[codeOrder[i]] = uint8(b)
	}
	h, err := newHuffman(cl[:])
	if err != nil {
		return nil, nil, err
	}
	lengths := make([]uint8, 0, nlen+ndist)
	for len(lengths) < nlen+ndist {
		s, err := f.symbol(h)
		if err != nil {
			return nil, nil, err
		}
		if s < 16 {
			lengths = append(lengths, uint8(s))
			continue
		}
		var prev uint8
		extra, base := uint(2), 3
		switch s {
		case 16:
			if len(lengths) == 0 {
				return nil, nil, errCorrupt
			}
			prev = lengths[len(lengths)-1]
		case 17:
			extra = 3
		default:
			extra, base = 7, 11
		}
		n, err := f.take(extra)
		if err != nil {
			return nil, nil, err
		}
		if len(lengths)+base+int(n) > nlen+ndist {
			return nil, nil, errCorrupt
		}
		for range base + int(n) {
			lengths = append(lengths, prev)
		}
	}
	lit, err := newHuffman(lengths[:nlen])
	if err != nil {
		return nil, nil, err
	}
	dist, err := newHuffman(lengths[nlen:])
	return lit, dist, err
}

// flush hands the output to sink and keeps a window of it.
func (f *inflater) flush() error {
	if err := f.sink(f.out[f.flushed:]); err != nil {
		return err
	}
	if len(f.out) > windowSize {
		n := copy(f.out, f.out[len(f.out)-windowSize:])
		f.out = f.out[:n]
	}
	f.flushed = len(f.out)
	return nil
}

func (f *inflater) emit(b ...byte) error {
	f.out = append(f.out, b...)
	f.written += int64(len(b))
	if len(f.out) >= 8*windowSize {
		return f.flush()
	}
	return nil
}

// block decodes the next block and reports whether it was the last one.
func (f *inflater) block() (bool, error) {
	head, err := f.take(3)
	if err != nil {
		return false, err
	}
	last := head&1 == 1
	var lit, dist *huffman
	switch head >> 1 {
	case 0:
		return last, f.stored()
	case 1:
		lit, dist = fixedCodes()
	case 2:
		if lit, dist, err = f.dynamicCodes(); err != nil {
			return false, err
		}
	default:
		return false, errCorrupt
	}
	for {
		s, err := f.symbol(lit)
		if err != nil {
			return false, err
		}
		if s < 256 {
			if err := f.emit(byte(s)); err != nil {
				return false, err
			}
			continue
		}
		if s == 256 {
			return last, f.flush()
		}
		s -= 257
		if s >= len(lengthBase) {
			return false, errCorrupt
		}
		extra, err := f.take(lengthExtra[s])
		if err != nil {
			return false, err
		}
		n := lengthBase[s] + int(extra)
		if s, err = f.symbol(dist); err != nil {
			return false, err
		}
		if s >= len(distBase) {
			return false, errCorrupt
		}
		if extra, err = f.take(distExtra[s]); err != nil {
			return false, err
		}
		from := len(f.out) - distBase[s] - int(extra)
		if from < 0 {
			return false, errCorrupt
		}
		for i := range n { // the copy may overlap its source
			f.out = append(f.out, f.out[from+i])
		}
		f.written += int64(n)
		if len(f.out) >= 8*windowSize {
			if err := f.flush(); err != nil {
				return false, err
			}
		}
	}
}

func (f *inflater) stored() error {
	f.bits >>= f.n % 8
	f.n -= f.n % 8
	v, err := f.take(32)
	if err != nil {
		return err
	}
	n := v & 0xffff
	if n != ^v>>16&0xffff {
		return errCorrupt
	}
	for range n {
		b, err := f.take(8)
		if err != nil {
			return err
		}
		if err := f.emit(byte(b)); err != nil {
			return err
		}
	}
	return f.flush()
}
