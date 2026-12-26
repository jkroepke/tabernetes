package main

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// posixRegexp compiles a regular expression of grep and sed with the regexp
// package of Go. A basic one has \( \) \{ \} \| \+ \? as operators, an extended
// one the same without the backslash, both as GNU grep and sed read them. Back
// references in the pattern do not work: RE2 has none.
func posixRegexp(pat string, extended bool, flags string) (*regexp.Regexp, error) {
	s, err := posixSyntax(pat, extended)
	if err != nil {
		return nil, err
	}
	if flags != "" {
		s = "(?" + flags + ")" + s
	}
	re, err := regexp.Compile(s)
	if err != nil {
		return nil, fmt.Errorf("invalid regular expression %q: %s", pat, strings.TrimPrefix(err.Error(), "error parsing regexp: "))
	}
	re.Longest()
	return re, nil
}

// posixSyntax translates a POSIX regular expression to the syntax of Go.
func posixSyntax(pat string, extended bool) (string, error) {
	var out strings.Builder
	// start: at the begin of the expression, a group or a branch, where a
	// basic expression takes "*" literally and "^" as an anchor
	start := true
	for i := 0; i < len(pat); i++ {
		c := pat[i]
		wasStart := start
		start = false
		switch c {
		case '\\':
			i++
			if i == len(pat) {
				return "", errors.New("trailing backslash in the regular expression")
			}
			c = pat[i]
			switch {
			case strings.IndexByte("(){}|+?", c) >= 0:
				if extended {
					out.WriteByte('\\')
				}
				out.WriteByte(c)
				start = !extended && (c == '(' || c == '|')
			case c >= '1' && c <= '9':
				return "", fmt.Errorf("back references (\\%c) in the regular expression are not supported", c)
			case c == '<' || c == '>':
				out.WriteString(`\b`)
			case c == '`':
				out.WriteString(`\A`)
			case c == '\'':
				out.WriteString(`\z`)
			case c == '\n':
				out.WriteByte(c)
			case c >= 0x80 || strings.IndexByte(`"#%&,-/:;=@_~!`+" ", c) >= 0:
				out.WriteByte(c)
			default: // \. \* \[ \w \s \b \n \t
				out.WriteByte('\\')
				out.WriteByte(c)
			}
		case '[':
			n, err := bracket(&out, pat[i:])
			if err != nil {
				return "", err
			}
			i += n - 1
		case '(', ')', '{', '}', '|', '+', '?':
			if !extended {
				out.WriteByte('\\')
			}
			out.WriteByte(c)
			start = extended && (c == '(' || c == '|')
		case '*':
			if wasStart {
				out.WriteByte('\\')
			}
			out.WriteByte(c)
		case '^':
			if !extended && !wasStart {
				out.WriteByte('\\')
			}
			out.WriteByte(c)
			start = wasStart
		case '$':
			rest := pat[i+1:]
			if !extended && rest != "" && !strings.HasPrefix(rest, `\)`) && !strings.HasPrefix(rest, `\|`) {
				out.WriteByte('\\')
			}
			out.WriteByte(c)
		default:
			out.WriteByte(c)
		}
	}
	return out.String(), nil
}

// bracket translates the bracket expression at the begin of pat and returns
// its length. "]" is an ordinary character at the first place, and so is a
// backslash everywhere, except in \n, \t and \].
func bracket(out *strings.Builder, pat string) (int, error) {
	i := 1
	out.WriteByte('[')
	if i < len(pat) && pat[i] == '^' {
		out.WriteByte('^')
		i++
	}
	for first := i; i < len(pat); i++ {
		switch c := pat[i]; {
		case c == ']' && i > first:
			out.WriteByte(']')
			return i + 1, nil
		case c == '[' && i+1 < len(pat) && pat[i+1] == ':':
			end := strings.Index(pat[i:], ":]")
			if end < 0 {
				return 0, errors.New("unterminated character class in the regular expression")
			}
			out.WriteString(pat[i : i+end+2])
			i += end + 1
		case c == '\\' && i+1 < len(pat) && strings.IndexByte("nt]", pat[i+1]) >= 0:
			out.WriteString(pat[i : i+2])
			i++
		case c == '[' || c == ']' || c == '\\':
			out.WriteByte('\\')
			out.WriteByte(c)
		default:
			out.WriteByte(c)
		}
	}
	return 0, errors.New("unterminated [ in the regular expression")
}
