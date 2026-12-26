package main

import (
	"context"
	"fmt"
	"io"
	"regexp"
	"strings"

	"mvdan.cc/sh/v3/interp"
)

// less shows its input page by page. Its keys are the common ones of less:
// space, b, d, u, j, k, g, G, the arrows, /pattern, n, N and q.
func less(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	files := args[:0:0]
	for _, a := range args {
		if a == "-" || !strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "+") { // -R, -S, +G: no difference here
			files = append(files, a)
		}
	}
	if !isTerminal(hc.Stdout) {
		return cat(ctx, hc, files, exec)
	}
	if len(files) == 0 && fromTerminal(hc.Stdin) {
		return fail(hc, 1, "usage: less file..., or command | less")
	}
	p := &pager{tty: termFrom(ctx)}
	if len(files) == 1 {
		p.name = files[0]
	}
	var text strings.Builder
	err := inputs(hc, "less", files, func(_ string, r io.Reader) error {
		_, err := io.Copy(&text, r)
		return err
	})
	if ctx.Err() != nil {
		return interp.ExitStatus(130)
	}
	if text.Len() == 0 {
		return err
	}
	for _, l := range strings.Split(strings.TrimSuffix(text.String(), "\n"), "\n") {
		p.lines = append(p.lines, expandTabs(strings.TrimSuffix(l, "\r")))
	}
	leave := p.tty.enterRaw()
	defer leave()
	for !p.quit {
		p.draw()
		select {
		case s := <-p.tty.keys:
			for _, k := range parseKeys(s) {
				p.key(k)
			}
		case <-ctx.Done():
			return interp.ExitStatus(130)
		}
	}
	return err
}

// expandTabs also drops the colors, so that a line can be cut into rows.
func expandTabs(s string) []rune {
	var out []rune
	for _, c := range stripANSI(s) {
		if c == '\t' {
			out = append(out, []rune("        ")[len(out)%8:]...)
		} else if c >= ' ' {
			out = append(out, c)
		}
	}
	return out
}

type pager struct {
	tty   *terminal
	name  string
	lines [][]rune
	top   int // row at the top
	quit  bool
	msg   string

	rows  []pagerRow // the lines cut to the width of the terminal
	width int

	typing bool // a pattern
	back   bool // the direction of the search: ? instead of /
	input  []rune
	re     *regexp.Regexp
}

type pagerRow struct {
	line int
	text []rune
}

// layout cuts the lines into rows and keeps the line at the top there.
func (p *pager) layout() (height int) {
	cols, rows := p.tty.size()
	if cols != p.width {
		line := 0
		if p.top < len(p.rows) {
			line = p.rows[p.top].line
		}
		p.rows, p.width, p.top = nil, cols, 0
		for i, l := range p.lines {
			if i == line {
				p.top = len(p.rows)
			}
			for len(l) > cols {
				p.rows = append(p.rows, pagerRow{i, l[:cols]})
				l = l[cols:]
			}
			p.rows = append(p.rows, pagerRow{i, l})
		}
	}
	height = rows - 1
	p.top = max(min(p.top, len(p.rows)-height), 0)
	return height
}

func (p *pager) draw() {
	height := p.layout()
	var b strings.Builder
	b.WriteString("\x1b[?25l\x1b[H")
	for y := range height {
		b.WriteString("\x1b[K")
		if i := p.top + y; i < len(p.rows) {
			b.WriteString(p.mark(string(p.rows[i].text)))
		} else {
			b.WriteString("~")
		}
		b.WriteString("\r\n")
	}
	b.WriteString("\x1b[K")
	switch {
	case p.typing:
		b.WriteString(map[bool]string{true: "?", false: "/"}[p.back] + string(p.input))
	case p.msg != "":
		b.WriteString("\x1b[7m" + p.msg + "\x1b[0m")
	case p.top+height >= len(p.rows):
		b.WriteString("\x1b[7m(END)\x1b[0m")
	case p.name != "" && p.top == 0:
		b.WriteString("\x1b[7m" + p.name + "\x1b[0m")
	default:
		b.WriteString(":")
	}
	b.WriteString("\x1b[?25h")
	io.WriteString(p.tty, b.String())
}

func (p *pager) mark(s string) string {
	if p.re == nil {
		return s
	}
	return p.re.ReplaceAllStringFunc(s, func(m string) string {
		if m == "" {
			return m
		}
		return "\x1b[7m" + m + "\x1b[27m"
	})
}

func (p *pager) key(k key) {
	height := p.layout()
	p.msg = ""
	if p.typing {
		switch {
		case k.name == "enter":
			p.typing = false
			if len(p.input) > 0 {
				re, err := posixRegexp(string(p.input), true, "")
				if err != nil {
					p.msg = err.Error()
					return
				}
				p.re = re
			}
			p.search(p.back, false)
		case k.name == "backspace" && len(p.input) > 0:
			p.input = p.input[:len(p.input)-1]
		case k.name == "esc", k.name == "ctrl-c", k.name == "backspace":
			p.typing = false
		case k.name == "":
			p.input = append(p.input, k.r)
		}
		return
	}
	switch {
	case k.r == 'q', k.r == 'Q', k.name == "ctrl-c":
		p.quit = true
	case k.r == ' ', k.r == 'f', k.name == "pgdown", k.name == "ctrl-f":
		p.top += height
	case k.r == 'b', k.name == "pgup", k.name == "ctrl-b":
		p.top -= height
	case k.r == 'd', k.name == "ctrl-d":
		p.top += height / 2
	case k.r == 'u', k.name == "ctrl-u":
		p.top -= height / 2
	case k.r == 'j', k.name == "down", k.name == "enter":
		p.top++
	case k.r == 'k', k.name == "up":
		p.top--
	case k.r == 'g', k.r == '<', k.name == "home":
		p.top = 0
	case k.r == 'G', k.r == '>', k.name == "end":
		p.top = len(p.rows)
	case k.r == '/', k.r == '?':
		p.typing, p.back, p.input = true, k.r == '?', nil
	case k.r == 'n':
		p.search(p.back, true)
	case k.r == 'N':
		p.search(!p.back, true)
	case k.r == 'h':
		p.msg = fmt.Sprintf("space b: page, j k: line, g G: begin and end, /pattern n N: search, q: quit (%d lines)", len(p.lines))
	}
}

// search goes to the next match, again: behind the row at the top.
func (p *pager) search(back, again bool) {
	if p.re == nil {
		p.msg = "No previous regular expression"
		return
	}
	step, i := 1, p.top
	if back {
		step = -1
	}
	if again || back {
		i += step
	}
	for ; i >= 0 && i < len(p.rows); i += step {
		if p.re.MatchString(string(p.rows[i].text)) {
			p.top = i
			return
		}
	}
	p.msg = "Pattern not found"
}
