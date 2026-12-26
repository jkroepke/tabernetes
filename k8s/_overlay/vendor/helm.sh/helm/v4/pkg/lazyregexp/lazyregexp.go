// Package lazyregexp compiles regular expressions on their first use. The
// variables of some packages of helm hold 1.3 MB of compiled ones, which every
// page would load with the heap snapshot.
package lazyregexp

import (
	"regexp"
	"sync"
)

// Regexp is a regexp.Regexp with the methods that the packages use.
type Regexp struct {
	expr string
	once sync.Once
	re   *regexp.Regexp
}

// New is regexp.MustCompile.
func New(expr string) *Regexp { return &Regexp{expr: expr} }

// MatchString is the one of regexp.Regexp.
func (r *Regexp) MatchString(s string) bool {
	r.once.Do(func() { r.re = regexp.MustCompile(r.expr) })
	return r.re.MatchString(s)
}
