package etcdshim

import (
	"bytes"
	"context"
	"net"
	"slices"
	"testing"
	"time"

	clientv3 "go.etcd.io/etcd/client/v3"
)

// snapshot returns the current state of the store.
func (s *store) snapshot() []byte {
	s.mu.Lock()
	st := s.snapState()
	s.mu.Unlock()
	b, _ := st.encode(nil)
	return b
}

func TestWatch(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go newServer(l, newStore()).Serve(l)
	c, err := clientv3.New(clientv3.Config{Endpoints: []string{l.Addr().String()}, DialTimeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	r, err := c.Put(ctx, "/a/x", "1")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("put rev %d", r.Header.Revision)
	w1 := c.Watch(ctx, "/a/", clientv3.WithPrefix(), clientv3.WithRev(r.Header.Revision+1), clientv3.WithPrevKV(), clientv3.WithProgressNotify())
	w2 := c.Watch(ctx, "/b/", clientv3.WithPrefix(), clientv3.WithPrevKV())
	time.Sleep(100 * time.Millisecond)
	c.Put(ctx, "/a/y", "2")
	c.Put(ctx, "/b/y", "2")
	for _, w := range []clientv3.WatchChan{w1, w2} {
		select {
		case resp := <-w:
			t.Logf("got %v err=%v", resp.Events, resp.Err())
			if len(resp.Events) != 1 {
				t.Fatalf("expected one event, got %d", len(resp.Events))
			}
		case <-ctx.Done():
			t.Fatal("timeout")
		}
	}
	if err := c.RequestProgress(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case resp := <-w1:
		t.Logf("progress: %v rev=%d", resp.IsProgressNotify(), resp.Header.Revision)
	case <-ctx.Done():
		t.Fatal("timeout")
	}
	tx, err := c.Txn(ctx).If(clientv3.Compare(clientv3.ModRevision("/a/x"), "=", r.Header.Revision)).Then(clientv3.OpPut("/a/x", "3")).Else(clientv3.OpGet("/a/x")).Commit()
	t.Logf("txn ok=%v err=%v", tx.Succeeded, err)
}

// kube-apiserver asks for the revision with a Get of the prefix of a resource
// and waits until its watch cache has seen it: the cache has to hear of it
// without asking.
func TestTellCaches(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := newStore()
	go newServer(l, s).Serve(l)
	c, err := clientv3.New(clientv3.Config{Endpoints: []string{l.Addr().String()}, DialTimeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	watchCtx, stop := context.WithCancel(ctx)
	cache := c.Watch(watchCtx, "/registry/pods/", clientv3.WithPrefix(), clientv3.WithProgressNotify(), clientv3.WithCreatedNotify())
	other := c.Watch(watchCtx, "/registry/pods/", clientv3.WithPrefix(), clientv3.WithCreatedNotify())
	for _, w := range []clientv3.WatchChan{cache, other} {
		if r := <-w; !r.Created {
			t.Fatalf("got %+v", r)
		}
	}
	silent := func(w clientv3.WatchChan) {
		t.Helper()
		select {
		case r := <-w:
			t.Fatalf("got %+v", r)
		case <-time.After(50 * time.Millisecond):
		}
	}
	for range 3 {
		if _, err := c.Put(ctx, "/registry/events/x", "1"); err != nil {
			t.Fatal(err)
		}
		silent(cache)
		r, err := c.Get(ctx, "/registry/pods")
		if err != nil {
			t.Fatal(err)
		}
		if got := <-cache; !got.IsProgressNotify() || got.Header.Revision != r.Header.Revision {
			t.Fatalf("got %+v, want a notification for revision %d", got, r.Header.Revision)
		}
		// the cache knows the revision now
		if _, err := c.Get(ctx, "/registry/pods"); err != nil {
			t.Fatal(err)
		}
		silent(cache)
	}
	// an event tells the revision, too
	p, err := c.Put(ctx, "/registry/pods/default/a", "1")
	if err != nil {
		t.Fatal(err)
	}
	if got := <-cache; len(got.Events) != 1 || got.Header.Revision != p.Header.Revision {
		t.Fatalf("got %+v", got)
	}
	if _, err := c.Get(ctx, "/registry/pods"); err != nil {
		t.Fatal(err)
	}
	silent(cache)
	// but not the one of another write right after it
	s.mu.Lock()
	for _, key := range []string{"/registry/pods/default/a", "/registry/events/x"} {
		s.rev++
		s.put(s.rev, []byte(key), []byte("2"), 0)
	}
	rev := s.rev
	s.wake()
	s.mu.Unlock()
	if got := <-cache; len(got.Events) != 1 || got.Events[0].Kv.ModRevision != rev-1 {
		t.Fatalf("got %+v", got)
	}
	if _, err := c.Get(ctx, "/registry/pods"); err != nil {
		t.Fatal(err)
	}
	if got := <-cache; !got.IsProgressNotify() || got.Header.Revision != rev {
		t.Fatalf("got %+v, want a notification for revision %d", got, rev)
	}
	for range 2 {
		if got := <-other; len(got.Events) != 1 {
			t.Fatalf("got %+v", got)
		}
	}
	silent(other)
	stop()
	for range cache {
	}
	if _, err := c.Get(ctx, "/registry/pods"); err != nil {
		t.Fatal(err)
	}
}

// A txn is all or nothing: one that fails writes nothing, also when it
// fails after a put.
func TestTxnAtomic(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go newServer(l, newStore()).Serve(l)
	c, err := clientv3.New(clientv3.Config{Endpoints: []string{l.Addr().String()}, DialTimeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, err = c.Txn(ctx).Then(clientv3.OpPut("/x", "1"), clientv3.OpPut("/y", "2", clientv3.WithLease(999))).Commit()
	if err == nil {
		t.Fatal("a put with an unknown lease worked")
	}
	r1, err := c.Put(ctx, "/z", "3")
	if err != nil {
		t.Fatal(err)
	}
	if r, err := c.Get(ctx, "/", clientv3.WithPrefix()); err != nil || len(r.Kvs) != 1 {
		t.Fatalf("keys after the failed txn: %v, %v", r.Kvs, err)
	}
	// The compares of a nested txn see the store before the txn, as in etcd.
	tx, err := c.Txn(ctx).If(clientv3.Compare(clientv3.Version("/z"), "=", 1)).Then(
		clientv3.OpPut("/z", "4"),
		clientv3.OpTxn([]clientv3.Cmp{clientv3.Compare(clientv3.Version("/z"), "=", 1)}, []clientv3.Op{clientv3.OpPut("/n", "ok")}, nil),
	).Commit()
	if err != nil || !tx.Succeeded || tx.Header.Revision != r1.Header.Revision+1 {
		t.Fatalf("nested txn: %+v, %v", tx, err)
	}
	if r, _ := c.Get(ctx, "/n"); len(r.Kvs) != 1 {
		t.Fatal("the nested txn took the wrong branch")
	}
}

func TestSnapshot(t *testing.T) {
	s := emptyStore() // the lease is over
	s.mu.Lock()
	s.leases[7] = &lease{id: 7, ttl: 60, expiry: time.Now(), keys: map[string]struct{}{}}
	s.rev++
	s.put(s.rev, []byte("/a"), []byte("1"), 0)
	s.rev++
	s.put(s.rev, []byte("/b"), []byte("2"), 7)
	s.rev++
	s.put(s.rev, []byte("/a"), []byte("3"), 0)
	s.rev++
	s.del(s.rev, "/b")
	s.rev++
	s.put(s.rev, []byte("/c"), []byte("4"), 7)
	s.mu.Unlock()

	r := newStore()
	if err := r.restore(s.snapshot()); err != nil {
		t.Fatal(err)
	}
	if r.rev != s.rev || r.compactRev != s.rev {
		t.Fatalf("rev %d compact %d, want %d", r.rev, r.compactRev, s.rev)
	}
	if kv := r.current("/a"); kv == nil || string(kv.Value) != "3" || kv.Version != 2 || kv.CreateRevision != 2 {
		t.Fatalf("/a = %v", kv)
	}
	if r.current("/b") != nil {
		t.Fatal("/b was deleted")
	}
	if l := r.leases[7]; l == nil || len(l.keys) != 1 || time.Until(l.expiry) < 50*time.Second {
		t.Fatalf("lease 7 = %+v", l)
	}
	if got := r.rangeKeys([]byte("/"), []byte("0")); len(got) != 2 {
		t.Fatalf("keys %v", got)
	}
	// A snapshot from the records of the last one is the same as a new one.
	s.mu.Lock()
	_, cache := s.snapState().encode(nil)
	s.rev++
	s.put(s.rev, []byte("/a"), []byte("5"), 0)
	cached, _ := s.snapState().encode(cache)
	s.mu.Unlock()
	if !bytes.Equal(cached, s.snapshot()) {
		t.Fatal("the snapshot from the cache differs")
	}
	if err := r.restore([]byte("tbs1\x05")); err == nil {
		t.Fatal("a cut snapshot restored")
	}
	w, err := Without(s.snapshot(), "/c")
	if err != nil {
		t.Fatal(err)
	}
	r = newStore()
	if err := r.restore(w); err != nil {
		t.Fatal(err)
	}
	if r.current("/c") != nil || r.current("/a") == nil || r.rev != s.rev {
		t.Fatalf("Without: /c %v, /a %v, rev %d", r.current("/c"), r.current("/a"), r.rev)
	}
}

func TestSaveLoop(t *testing.T) {
	s := newStore()
	s.volatile = []string{"/registry/leases/"}
	saves := make(chan []byte, 16)
	ready := make(chan struct{})
	go s.saveLoop(func(b []byte) { saves <- b }, 10*time.Millisecond, ready)
	put := func(key string) {
		s.mu.Lock()
		s.rev++
		s.put(s.rev, []byte(key), []byte("x"), 0)
		s.mu.Unlock()
	}
	saved := func(want bool, what string) {
		t.Helper()
		select {
		case <-saves:
			if !want {
				t.Fatalf("saved %s", what)
			}
		case <-time.After(100 * time.Millisecond):
			if want {
				t.Fatalf("did not save %s", what)
			}
		}
	}
	put("/registry/pods/default/a")
	saved(false, "before the cluster was ready")
	close(ready)
	saved(true, "once the cluster was ready")
	saved(false, "again without a change")
	put("/registry/leases/kube-node-lease/tab-1")
	saved(false, "for a heartbeat")
	put("/registry/pods/default/b")
	saved(true, "a new pod")
	s.mu.Lock()
	s.rev++
	s.del(s.rev, "/registry/pods/default/a")
	s.mu.Unlock()
	saved(true, "a deleted pod")
}

// Changes that come together are one save, and a change while a save runs is in the next one.
func TestSaveLoopCombines(t *testing.T) {
	s := newStore()
	put := func(key string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.rev++
		s.put(s.rev, []byte(key), []byte("x"), 0)
	}
	saves := make(chan []byte, 16)
	during := make(chan string, 1) // a key to write while a save runs
	go s.saveLoop(func(b []byte) {
		select {
		case key := <-during:
			put(key)
		default:
		}
		saves <- b
	}, 200*time.Millisecond, nil)
	next := func(keys ...string) {
		t.Helper()
		select {
		case b := <-saves:
			r := emptyStore()
			if err := r.restore(b); err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(r.sorted, keys) {
				t.Fatalf("saved %v, want %v", r.sorted, keys)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("did not save %v", keys)
		}
	}
	next()
	during <- "/d"
	put("/a")
	put("/b")
	put("/c")
	next("/a", "/b", "/c")
	next("/a", "/b", "/c", "/d")
	select {
	case <-saves:
		t.Fatal("saved again without a change")
	case <-time.After(500 * time.Millisecond):
	}
}

// TestFirstPut: only a write below the prefix counts, not a restored key or another value.
func TestFirstPut(t *testing.T) {
	old := newStore()
	old.rev++
	old.put(old.rev, []byte("/claims/old"), []byte("big"), 0)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv, err := Start(l, Options{Snapshot: old.snapshot()})
	if err != nil {
		t.Fatal(err)
	}
	first := srv.FirstPut("/claims/", "big")
	done := func() bool {
		select {
		case <-first:
			return true
		default:
			return false
		}
	}
	c := srv.Client()
	put := func(key, value string) {
		if _, err := c.Put(context.Background(), key, value); err != nil {
			t.Fatal(err)
		}
	}
	put("/claim", "big")
	put("/claims/new", "small")
	if done() {
		t.Fatal("closed without such a write below the prefix")
	}
	put("/claims/new", "a big one")
	if !done() {
		t.Fatal("still open after a write below the prefix")
	}
	put("/claims/new", "a big one") // does not close it again
}

// TestWritten: writes and deletions below the prefixes count, others do not.
func TestWritten(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv, err := Start(l, Options{Volatile: []string{"/b/"}})
	if err != nil {
		t.Fatal(err)
	}
	written, c, ctx := srv.Written("/a/", "/b/"), srv.Client(), context.Background()
	last := written()
	if last != 0 {
		t.Fatalf("written at %d before the first write", last)
	}
	for _, step := range []struct {
		name  string
		do    func() error
		tells bool
	}{
		{"another key", func() error { _, err := c.Put(ctx, "/ab", "1"); return err }, false},
		{"a new key", func() error { _, err := c.Put(ctx, "/a/x", "1"); return err }, true},
		{"the same value again", func() error { _, err := c.Put(ctx, "/a/x", "1"); return err }, true},
		{"a volatile key", func() error { _, err := c.Put(ctx, "/b/x", "1"); return err }, true},
		{"a read", func() error { _, err := c.KV.Get(ctx, "/a/x"); return err }, false},
		{"a deletion", func() error { _, err := c.Delete(ctx, "/a/x"); return err }, true},
		{"a deletion of nothing", func() error { _, err := c.Delete(ctx, "/a/x"); return err }, false},
	} {
		if err := step.do(); err != nil {
			t.Fatal(err)
		}
		if now := written(); (now > last) != step.tells || now < last {
			t.Errorf("%s: %d after %d", step.name, now, last)
		} else {
			last = now
		}
	}
}

// TestClient checks the in-process client: writes, reads, a watch, a lease
// and that a write copies the value of the caller.
func TestClient(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv, err := Start(l, Options{})
	if err != nil {
		t.Fatal(err)
	}
	c := srv.Client()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if eps := c.Endpoints(); len(eps) != 1 {
		t.Fatalf("endpoints %v", eps)
	}
	if st, err := c.Status(ctx, c.Endpoints()[0]); err != nil || st.Version == "" {
		t.Fatalf("status %v %v", st, err)
	}
	w := c.Watch(ctx, "/a/", clientv3.WithPrefix())
	val := []byte("1")
	r, err := c.Put(ctx, "/a/x", string(val))
	if err != nil {
		t.Fatal(err)
	}
	buf := []byte("v")
	tx, err := c.Txn(ctx).Then(clientv3.OpPut("/a/y", string(buf))).Commit()
	if err != nil || !tx.Succeeded {
		t.Fatal(err)
	}
	buf[0] = 'X'
	g, err := c.KV.Get(ctx, "/a/", clientv3.WithPrefix())
	if err != nil {
		t.Fatal(err)
	}
	if len(g.Kvs) != 2 || string(g.Kvs[1].Value) != "v" || g.Header.Revision != r.Header.Revision+1 {
		t.Fatalf("get %v", g.Kvs)
	}
	got := 0
	for got < 2 {
		select {
		case resp := <-w:
			got += len(resp.Events)
		case <-ctx.Done():
			t.Fatalf("watch got %d events", got)
		}
	}
	lease, err := c.Grant(ctx, 60)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.KeepAliveOnce(ctx, lease.ID); err != nil {
		t.Fatal(err)
	}
}

// A change right after a save is in the next one with Flush, long before the Interval ends.
func TestFlush(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	var last []byte // Flush returns after Save, so there is no race
	srv, err := Start(l, Options{Save: func(b []byte) { last = b }, Interval: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	srv.Flush()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := srv.Client().Put(ctx, "/a/x", "1"); err != nil {
		t.Fatal(err)
	}
	srv.Flush()
	restored := newStore()
	if err := restored.restore(last); err != nil {
		t.Fatal(err)
	}
	if kv := restored.current("/a/x"); kv == nil || string(kv.Value) != "1" {
		t.Fatalf("the snapshot has %v", kv)
	}

	last = nil
	srv.Flush()
	if last != nil {
		t.Fatal("saved without a change")
	}

	without, err := Start(l, Options{})
	if err != nil {
		t.Fatal(err)
	}
	without.Flush() // does not block
}

// A lease ends on time, also when it came after a longer one or was renewed, and
// a store without leases does not look for them.
func TestLeaseExpiry(t *testing.T) {
	s := newStore()
	add := func(id, ttl int64) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.addLease(id, ttl)
		s.rev++
		s.put(s.rev, []byte{'0' + byte(id)}, nil, id)
	}
	want := func(keys string, leases bool) {
		t.Helper()
		s.mu.Lock()
		defer s.mu.Unlock()
		got := ""
		for _, k := range s.sorted {
			if s.current(k) != nil {
				got += k
			}
		}
		if got != keys || s.expires.IsZero() == leases {
			t.Fatalf("keys %q, want %q, next look %s", got, keys, s.expires)
		}
	}
	time.Sleep(50 * time.Millisecond)
	want("", false)
	add(1, 3600)
	time.Sleep(50 * time.Millisecond) // the loop sleeps for an hour now
	add(2, 1)
	add(3, 2)
	time.Sleep(500 * time.Millisecond)
	want("123", true)
	time.Sleep(time.Second) // 1.5 s
	want("13", true)
	s.mu.Lock()
	s.leases[3].expiry = s.leases[3].expiry.Add(time.Second) // renewed
	s.mu.Unlock()
	time.Sleep(time.Second) // 2.5 s
	want("13", true)
	time.Sleep(time.Second) // 3.5 s
	want("1", true)
}

// addLease wakes expireLoop only for a lease that ends before the next look.
func TestLeaseEarlier(t *testing.T) {
	s := emptyStore()
	told := func() bool {
		select {
		case <-s.earlier:
			return true
		default:
			return false
		}
	}
	for i, tc := range []struct {
		ttl  int64
		want bool
	}{{60, true}, {90, false}, {30, true}} {
		s.addLease(int64(i+1), tc.ttl)
		if got := told(); got != tc.want {
			t.Errorf("lease of %d s: told %v", tc.ttl, got)
		}
		s.expires = s.expire(time.Now())
	}
	if d := time.Until(s.expires); d > 30*time.Second || d < 29*time.Second {
		t.Errorf("the next look is in %s", d)
	}
}
