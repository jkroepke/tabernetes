//go:build (!unix && !windows) || plan9

package flock

// The page has no other process that could hold the lock, and only one helm runs
// at a time.

func (f *Flock) Lock() error {
	f.m.Lock()
	defer f.m.Unlock()
	f.l = true
	return nil
}

func (f *Flock) RLock() error {
	f.m.Lock()
	defer f.m.Unlock()
	f.r = true
	return nil
}

func (f *Flock) Unlock() error {
	f.m.Lock()
	defer f.m.Unlock()
	f.l, f.r = false, false
	return nil
}

func (f *Flock) TryLock() (bool, error) { return true, f.Lock() }

func (f *Flock) TryRLock() (bool, error) { return true, f.RLock() }
