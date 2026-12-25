package cobra

import "github.com/spf13/pflag"

// ForgetCompletions drops the completion functions of all flags of c and of
// the commands below it. Cobra keeps them in a global map, with everything
// that they point to: each kubectl of the terminal, which is a function call
// here and not a process, left ~0.7 MiB behind.
func (c *Command) ForgetCompletions() {
	flagCompletionMutex.Lock()
	defer flagCompletionMutex.Unlock()
	c.forgetCompletions(func(f *pflag.Flag) { delete(flagCompletionFunctions, f) })
}

func (c *Command) forgetCompletions(forget func(*pflag.Flag)) {
	for _, flags := range []*pflag.FlagSet{c.flags, c.pflags, c.parentsPflags} {
		if flags != nil {
			flags.VisitAll(forget)
		}
	}
	for _, sub := range c.commands {
		sub.forgetCompletions(forget)
	}
}
