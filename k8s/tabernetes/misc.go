package main

import (
	"bufio"
	"compress/gzip"
	"context"
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/itchyny/timefmt-go"
	"mvdan.cc/sh/v3/interp"
)

// date, sleep, env, printenv, envsubst, gzip and the checksums.

func sleepCmd(ctx context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	if len(args) == 0 {
		return fail(hc, 1, "usage: sleep seconds")
	}
	var d time.Duration
	for _, a := range args {
		t, err := seconds(a)
		if err != nil {
			return fail(hc, 1, "sleep: %v", err)
		}
		d += t
	}
	select {
	case <-time.After(d):
		return nil
	case <-ctx.Done():
		return interp.ExitStatus(130)
	}
}

func date(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	args = slices.Clone(args)
	for i, a := range args { // -Iseconds, the only short option with an optional value
		if v, ok := strings.CutPrefix(a, "-I"); ok {
			args[i] = "--iso-8601=" + v
		}
	}
	o, args, err := opts("date", args, "ud:r:R~", map[string]string{
		"utc": "u", "universal": "u", "date": "d", "reference": "r", "rfc-email": "R", "iso-8601": "~", "rfc-3339": "=",
	})
	if err != nil {
		return fail(hc, 1, "%v", err)
	}
	at := time.Now()
	if f, ok := o["r"]; ok {
		fi, err := os.Stat(abs(hc, f))
		if err != nil {
			return fail(hc, 1, "date: %s: %v", f, unwrap(err))
		}
		at = fi.ModTime()
	}
	loc := time.Local
	if _, offset := at.In(loc).Zone(); has(o, "u") || hc.Env.Get("TZ").String() == "UTC" || offset == 0 {
		loc = time.UTC // Go calls the zone of the browser UTC+0 then
	}
	at = at.In(loc)
	if d, ok := o["d"]; ok {
		if at, err = parseDate(d, at); err != nil {
			return fail(hc, 1, "date: %v", err)
		}
		at = at.In(loc)
	}
	format := "%a %b %e %H:%M:%S %Z %Y"
	switch {
	case len(args) > 1 || len(args) == 1 && args[0][0] != '+':
		return fail(hc, 1, "date: cannot set date (usage: date [-u] [-d date] [+format])")
	case len(args) == 1:
		format = args[0][1:]
	case has(o, "R"):
		format = "%a, %d %b %Y %H:%M:%S %z"
	case has(o, "="):
		format = map[bool]string{true: "%Y-%m-%d", false: "%Y-%m-%d %H:%M:%S%:z"}[o["="] == "date"]
	case has(o, "~"):
		var ok bool
		if format, ok = map[string]string{
			"": "%Y-%m-%d", "date": "%Y-%m-%d", "hours": "%Y-%m-%dT%H%:z", "minutes": "%Y-%m-%dT%H:%M%:z",
			"seconds": "%Y-%m-%dT%H:%M:%S%:z", "ns": "%Y-%m-%dT%H:%M:%S,%N%:z",
		}[o["~"]]; !ok {
			return fail(hc, 1, "date: invalid argument '%s' for --iso-8601", o["~"])
		}
	}
	return put(hc.Stdout, strftime(at, format))
}

var dateFraction = regexp.MustCompile(`%%|%([0-9]?)N`)

// strftime adds the %N of GNU date, the nanoseconds, to timefmt.
func strftime(t time.Time, format string) string {
	format = dateFraction.ReplaceAllStringFunc(format, func(m string) string {
		if m == "%%" {
			return m
		}
		ns := fmt.Sprintf("%09d", t.Nanosecond())
		if n, err := strconv.Atoi(m[1 : len(m)-1]); err == nil && n > 0 {
			ns = ns[:n]
		}
		return ns
	})
	return timefmt.Format(t, format)
}

var dateStep = regexp.MustCompile(`(?i)([-+]?)\s*(\d+)?\s*\b(second|sec|minute|min|hour|day|week|month|year)s?\b(\s+ago\b)?`)

// parseDate reads what guides pass to date -d: @1700000000, 2026-12-25,
// RFC 3339, and "now", "yesterday", "+1 hour", "2 days ago" with or without one
// of those in front.
func parseDate(s string, now time.Time) (time.Time, error) {
	bad := fmt.Errorf("invalid date '%s'", s)
	at := now
	type step struct {
		n    int
		unit string
	}
	var steps []step
	rest := dateStep.ReplaceAllStringFunc(s, func(m string) string {
		p := dateStep.FindStringSubmatch(m)
		n := 1
		if p[2] != "" {
			n, _ = strconv.Atoi(p[2])
		}
		if (p[1] == "-") != (p[4] != "") {
			n = -n
		}
		steps = append(steps, step{n, strings.ToLower(p[3])})
		return " "
	})
	rest = strings.TrimSpace(rest)
	midnight := func(t time.Time) time.Time { return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, t.Location()) }
	switch strings.ToLower(rest) {
	case "", "now":
	case "today":
	case "midnight":
		at = midnight(at)
	case "yesterday":
		at = at.AddDate(0, 0, -1)
	case "tomorrow":
		at = at.AddDate(0, 0, 1)
	default:
		if sec, ok := strings.CutPrefix(rest, "@"); ok {
			f, err := strconv.ParseFloat(sec, 64)
			if err != nil {
				return at, bad
			}
			at = time.Unix(int64(f), int64((f-float64(int64(f)))*1e9))
			break
		}
		ok := false
		for _, layout := range []string{
			time.RFC3339, "2006-01-02T15:04:05Z0700", "2006-01-02T15:04:05", "2006-01-02 15:04:05 Z07:00", "2006-01-02 15:04:05 -0700",
			"2006-01-02 15:04:05 MST", "2006-01-02 15:04:05", "2006-01-02 15:04", "2006-01-02", "20060102", "01/02/2006",
			time.RFC1123Z, time.RFC1123, time.UnixDate, "Jan 2 2006", "2 Jan 2006", "Jan 2 15:04:05 2006 MST", "Jan _2 15:04:05 2006 MST",
		} {
			if t, err := time.ParseInLocation(layout, rest, now.Location()); err == nil {
				at, ok = t, true
				break
			}
		}
		if t, err := time.ParseInLocation("15:04", rest, now.Location()); !ok && err == nil {
			at, ok = midnight(at).Add(time.Duration(t.Hour())*time.Hour+time.Duration(t.Minute())*time.Minute), true
		}
		if !ok {
			return at, bad
		}
	}
	for _, s := range steps {
		switch s.unit {
		case "sec", "second":
			at = at.Add(time.Duration(s.n) * time.Second)
		case "min", "minute":
			at = at.Add(time.Duration(s.n) * time.Minute)
		case "hour":
			at = at.Add(time.Duration(s.n) * time.Hour)
		case "day":
			at = at.AddDate(0, 0, s.n)
		case "week":
			at = at.AddDate(0, 0, 7*s.n)
		case "month":
			at = at.AddDate(0, s.n, 0)
		case "year":
			at = at.AddDate(s.n, 0, 0)
		}
	}
	return at, nil
}

func env(ctx context.Context, hc interp.HandlerContext, args []string, exec interp.ExecHandlerFunc) error {
	o, args, err := optsFirst("env", args, "iu::0", map[string]string{"ignore-environment": "i", "unset": "u", "null": "0"})
	if err != nil {
		return fail(hc, 125, "%v", err)
	}
	vars := []string{}
	set := func(name string) func(string) bool {
		return func(v string) bool { return strings.HasPrefix(v, name+"=") }
	}
	if !has(o, "i") {
		vars = exported(hc.Env)
	}
	for _, u := range strings.Split(o["u"], "\n") {
		vars = slices.DeleteFunc(vars, set(u))
	}
	for len(args) > 0 {
		name, _, ok := strings.Cut(args[0], "=")
		if !ok {
			break
		}
		vars = append(slices.DeleteFunc(vars, set(name)), args[0])
		args = args[1:]
	}
	if len(args) == 0 {
		end := "\n"
		if has(o, "0") {
			end = "\x00"
		}
		for _, v := range vars {
			io.WriteString(hc.Stdout, v+end)
		}
		return nil
	}
	return child{
		name: "env", src: `"$@"`, params: append([]string{"--"}, args...), env: vars,
		stdio: stdio{hc.Stdin, hc.Stdout, hc.Stderr},
	}.run(ctx, hc, exec)
}

func printenv(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	vars := exported(hc.Env)
	if len(args) == 0 {
		for _, v := range vars {
			fmt.Fprintln(hc.Stdout, v)
		}
		return nil
	}
	code := 0
	for _, a := range args {
		i := slices.IndexFunc(vars, func(v string) bool { return strings.HasPrefix(v, a+"=") })
		if i < 0 {
			code = 1
			continue
		}
		fmt.Fprintln(hc.Stdout, vars[i][len(a)+1:])
	}
	return exitCode(code)
}

var envsubstVar = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)`)

// envsubst puts the exported variables into its input. With an argument
// ('$NAME ${OTHER}') only the variables named there.
func envsubst(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
	o, args, err := opts("envsubst", args, "v", map[string]string{"variables": "v"})
	if err != nil || len(args) > 1 {
		return fail(hc, 1, "usage: envsubst [format] < file")
	}
	name := func(m []string) string { return m[1] + m[2] }
	var only []string
	if len(args) == 1 {
		for _, m := range envsubstVar.FindAllStringSubmatch(args[0], -1) {
			only = append(only, name(m))
		}
		if has(o, "v") {
			for _, n := range only {
				fmt.Fprintln(hc.Stdout, n)
			}
			return nil
		}
	}
	vars := map[string]string{}
	for _, v := range exported(hc.Env) {
		k, v, _ := strings.Cut(v, "=")
		vars[k] = v
	}
	in := bufio.NewReader(stdinOf(hc))
	for {
		l, rerr := in.ReadString('\n')
		l = envsubstVar.ReplaceAllStringFunc(l, func(m string) string {
			n := name(envsubstVar.FindStringSubmatch(m))
			if len(args) == 1 && !slices.Contains(only, n) {
				return m
			}
			return vars[n]
		})
		if _, err := io.WriteString(hc.Stdout, l); err != nil {
			return interp.ExitStatus(141)
		}
		if rerr != nil {
			return nil
		}
	}
}

// gzipCmd is gzip, gunzip and zcat.
func gzipCmd(name string) util {
	return func(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
		o, args, err := opts(name, args, "dckfnqv#", map[string]string{
			"decompress": "d", "uncompress": "d", "stdout": "c", "to-stdout": "c", "keep": "k", "force": "f", "best": "9", "fast": "1",
		})
		if err != nil {
			return fail(hc, 1, "%v", err)
		}
		if name != "gzip" {
			o["d"] = ""
		}
		if name == "zcat" {
			o["c"] = ""
		}
		level := gzip.DefaultCompression
		if n, err := strconv.Atoi(o["#"]); err == nil && n >= 1 && n <= 9 {
			level = n
		}
		convert := func(w io.Writer, r io.Reader) error {
			if has(o, "d") {
				z, err := gzip.NewReader(r)
				if err != nil {
					if errors.Is(err, gzip.ErrHeader) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
						return errors.New("not in gzip format")
					}
					return err
				}
				_, err = io.Copy(w, z)
				return err
			}
			z, err := gzip.NewWriterLevel(w, level)
			if err != nil {
				return err
			}
			if _, err := io.Copy(z, r); err != nil {
				return err
			}
			return z.Close()
		}
		if len(args) == 0 {
			args = []string{"-"}
		}
		code := 0
		for _, a := range args {
			if a == "-" {
				if err := convert(hc.Stdout, stdinOf(hc)); err != nil {
					fmt.Fprintf(hc.Stderr, "%s: stdin: %v\n", name, err)
					code = 1
				}
				continue
			}
			to := a + ".gz"
			err := func() error {
				if has(o, "d") {
					var ok bool
					if to, ok = strings.CutSuffix(a, ".gz"); !ok {
						if t, tgz := strings.CutSuffix(a, ".tgz"); tgz {
							to = t + ".tar"
						} else if !has(o, "c") {
							return errors.New("unknown suffix -- ignored")
						}
					}
				}
				f, err := os.Open(abs(hc, a))
				if err != nil {
					return unwrap(err)
				}
				defer f.Close()
				if has(o, "c") {
					return convert(hc.Stdout, f)
				}
				if _, err := os.Stat(abs(hc, to)); err == nil && !has(o, "f") {
					return fmt.Errorf("%s already exists (-f overwrites it)", to)
				}
				w, err := os.Create(abs(hc, to))
				if err != nil {
					return unwrap(err)
				}
				defer w.Close()
				if err := convert(w, f); err != nil {
					os.Remove(abs(hc, to))
					return err
				}
				if !has(o, "k") {
					return os.Remove(abs(hc, a))
				}
				return nil
			}()
			if err != nil {
				fmt.Fprintf(hc.Stderr, "%s: %s: %v\n", name, a, err)
				code = 1
			}
		}
		return exitCode(code)
	}
}

// sumCmd is md5sum, sha1sum, sha256sum and sha512sum.
func sumCmd(name string) util {
	newHash := map[string]func() hash.Hash{"md5sum": md5.New, "sha1sum": sha1.New, "sha256sum": sha256.New, "sha512sum": sha512.New}[name]
	return func(_ context.Context, hc interp.HandlerContext, args []string, _ interp.ExecHandlerFunc) error {
		o, args, err := opts(name, args, "cbtqs", map[string]string{"check": "c", "quiet": "q", "status": "s", "ignore-missing": "~", "strict": "~"})
		if err != nil {
			return fail(hc, 1, "%v", err)
		}
		sum := func(r io.Reader) (string, error) {
			h := newHash()
			_, err := io.Copy(h, r)
			return hex.EncodeToString(h.Sum(nil)), err
		}
		if !has(o, "c") {
			return inputs(hc, name, args, func(file string, r io.Reader) error {
				s, err := sum(r)
				if err != nil {
					return fail(hc, 1, "%s: %s: %v", name, file, unwrap(err))
				}
				return put(hc.Stdout, s, "  ", file)
			})
		}
		bad, listed := 0, 0
		err = inputs(hc, name, args, func(_ string, r io.Reader) error {
			for _, l := range lines(r) {
				want, file, ok := strings.Cut(l, " ")
				if !ok {
					continue
				}
				listed++
				file = strings.TrimLeft(file, " *")
				result := "OK"
				var f io.ReadCloser = io.NopCloser(stdinOf(hc))
				var err error
				if file != "-" {
					f, err = os.Open(filepath.Clean(abs(hc, file)))
				}
				if err != nil {
					fmt.Fprintf(hc.Stderr, "%s: %s: %v\n", name, file, unwrap(err))
					result = "FAILED open or read"
				} else {
					got, _ := sum(f)
					f.Close()
					if !strings.EqualFold(got, want) {
						result = "FAILED"
					}
				}
				if result != "OK" {
					bad++
				}
				if !has(o, "s") && (result != "OK" || !has(o, "q")) {
					fmt.Fprintf(hc.Stdout, "%s: %s\n", file, result)
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		if listed == 0 {
			return fail(hc, 1, "%s: no properly formatted checksum lines found", name)
		}
		if bad > 0 {
			return fail(hc, 1, "%s: WARNING: %d computed checksum did NOT match", name, bad)
		}
		return nil
	}
}
