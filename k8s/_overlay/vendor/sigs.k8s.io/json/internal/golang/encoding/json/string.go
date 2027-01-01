package json

// stringEnd returns the index of the quote that ends the string which data[i] is in. If the string
// has no end or something is wrong in it, it returns an index from which the scanner finds that out.
func stringEnd(data []byte, i int) int {
	for {
		i += plain(data[i:], false)
		if i == len(data) {
			return i
		}
		switch c := data[i]; {
		case c == '"', c < ' ':
			return i
		case c == '\\':
			n := escapeLen(data[i:])
			if n == 0 {
				return i
			}
			i += n
		default: // not ASCII, or one of the last seven bytes
			i++
		}
	}
}

// escapeLen returns the length of the escape sequence at the start of b, 0 if there is none.
func escapeLen(b []byte) int {
	if len(b) < 2 {
		return 0
	}
	switch b[1] {
	case 'b', 'f', 'n', 'r', 't', '\\', '/', '"':
		return 2
	case 'u':
		if len(b) < 6 {
			return 0
		}
		for _, c := range b[2:6] {
			if ('0' > c || c > '9') && ('a' > c || c > 'f') && ('A' > c || c > 'F') {
				return 0
			}
		}
		return 6
	}
	return 0
}
