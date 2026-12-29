package main

import (
	"bytes"
	"context"
	"io"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"mvdan.cc/sh/v3/interp"
)

// Tab completion for the terminal: command names, file names, and for kubectl
// and helm whatever their cobra "__complete" command offers (resource types,
// names from the cluster, flags).

// cobra's ShellCompDirective bits.
const (
	compError       = 1
	compNoSpace     = 2
	compNoFileComp  = 4
	compFilterExt   = 8
	compFilterDirs  = 16
	completeTimeout = 5 * time.Second
)

type completion struct {
	word    string   // the word under the cursor, replaced by an item
	items   []string // the candidates, each a full replacement of word
	noSpace bool     // no space after a single candidate
}

// complete completes the end of line. builtins are the commands of the
// terminal (join, proxy, ...).
func (s *shell) complete(line string, builtins []string) completion {
	// Only the last command of a pipeline or list counts.
	seg := line[strings.LastIndexAny(line, "|;&($`")+1:]
	words := strings.Fields(seg)
	if len(words) == 0 || strings.HasSuffix(seg, " ") || strings.HasSuffix(seg, "\t") {
		words = append(words, "")
	}
	word := words[len(words)-1]
	c := completion{word: word}
	name := words[0]
	if f, ok := s.comp.Load(name); ok {
		name = strings.TrimPrefix(f.(string), "__start_")
	}
	switch {
	case len(words) == 1 && !strings.Contains(word, "/"):
		if s.sess != nil {
			builtins = slices.Concat(builtins, s.sess.extras)
		}
		c.items = commandNames(word, builtins)
	case name == "kubectl" || name == "k":
		return s.completeCobra(words[1:], func(ctx context.Context, args []string, out io.Writer) {
			runKubectl(ctx, args, nil, out, io.Discard)
		})
	case name == "helm":
		return s.completeCobra(words[1:], s.completeHelm)
	case name == "proxy":
		ctx, cancel := context.WithTimeout(context.Background(), completeTimeout)
		defer cancel()
		if net, err := clusterNet(ctx); err == nil {
			c.items = withPrefix(net.serviceNames(), word)
		}
	default:
		c.items, c.noSpace = s.completeFile(word, nil, false)
	}
	return c
}

// completeCmd is the builtin complete, for the lines of the kubectl
// documentation: "source <(kubectl completion bash)" and "complete -o default
// -F __start_kubectl k". Tab asks kubectl without them, but the second one
// gives another name for kubectl. Other functions do not run.
func (s *shell) completeCmd(hc interp.HandlerContext, args []string) error {
	o, names, err := opts("complete", args, "prDEIabcdefgjksuvo:F:W:C:A:G:P:S:X:", nil)
	if err != nil {
		return fail(hc, 2, "%v", err)
	}
	for _, name := range names {
		switch {
		case has(o, "r"):
			s.comp.Delete(name)
		case !has(o, "p"):
			s.comp.Store(name, o["F"])
		}
	}
	return nil
}

func withPrefix(names []string, prefix string) []string {
	return slices.DeleteFunc(names, func(name string) bool { return !strings.HasPrefix(name, prefix) })
}

func commandNames(prefix string, builtins []string) []string {
	names := append([]string{"kubectl", "k", "helm", "kustomize"}, builtins...)
	for name := range coreutils {
		names = append(names, name)
	}
	for _, name := range shellBuiltins {
		if interp.IsBuiltin(name) {
			names = append(names, name)
		}
	}
	var out []string
	for _, n := range names {
		if strings.HasPrefix(n, prefix) && !strings.HasPrefix(n, "tabernetes-") {
			out = append(out, n)
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// completeCobra asks the command itself, like its bash completion does. args
// ends with the word under the cursor.
func (s *shell) completeCobra(args []string, run func(ctx context.Context, args []string, out io.Writer)) completion {
	word := args[len(args)-1]
	c := completion{word: word}
	ctx, cancel := context.WithTimeout(context.Background(), completeTimeout)
	defer cancel()
	var out bytes.Buffer
	run(ctx, append([]string{"__complete"}, args...), &out)

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	directive := 0
	if last := lines[len(lines)-1]; strings.HasPrefix(last, ":") {
		directive, _ = strconv.Atoi(last[1:])
		lines = lines[:len(lines)-1]
	}
	if directive&compError != 0 {
		return c
	}
	var items []string
	for _, l := range lines {
		item, _, _ := strings.Cut(l, "\t") // "name\tdescription"
		if item != "" {
			items = append(items, item)
		}
	}
	switch {
	case directive&compFilterExt != 0:
		// The items are file extensions (kubectl apply -f).
		c.items, c.noSpace = s.completeFile(word, items, false)
	case directive&compFilterDirs != 0:
		c.items, c.noSpace = s.completeFile(word, nil, true)
	case len(items) == 0 && directive&compNoFileComp == 0:
		c.items, c.noSpace = s.completeFile(word, nil, false)
	default:
		for _, item := range items {
			if strings.HasPrefix(item, word) {
				c.items = append(c.items, item)
			}
		}
		c.noSpace = directive&compNoSpace != 0
	}
	return c
}

// completeFile completes word as a path, relative to the working directory of
// the shell. exts limits files to these extensions, dirsOnly to directories.
func (s *shell) completeFile(word string, exts []string, dirsOnly bool) ([]string, bool) {
	dirPart, base := "", word
	if i := strings.LastIndex(word, "/"); i >= 0 {
		dirPart, base = word[:i+1], word[i+1:]
	}
	dir := dirPart
	switch {
	case dir == "":
		dir = s.dir()
	case strings.HasPrefix(dir, "~/"):
		dir = path.Join("/root", dir[2:])
	case !path.IsAbs(dir):
		dir = path.Join(s.dir(), dir)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, false
	}
	var items []string
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, base) || strings.HasPrefix(name, ".") && !strings.HasPrefix(base, ".") {
			continue
		}
		isDir := e.IsDir()
		if !isDir {
			if fi, err := os.Stat(path.Join(dir, name)); err == nil && fi.IsDir() { // a symlink to a directory
				isDir = true
			}
		}
		switch {
		case isDir:
			items = append(items, dirPart+name+"/")
		case dirsOnly:
		case len(exts) > 0 && !slices.ContainsFunc(exts, func(ext string) bool { return strings.HasSuffix(name, "."+ext) }):
		default:
			items = append(items, dirPart+name)
		}
	}
	slices.Sort(items)
	// A directory gets no space, so the next tab goes on inside it.
	return items, len(items) == 1 && strings.HasSuffix(items[0], "/")
}
