package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestAdaptBundle(t *testing.T) {
	dir := t.TempDir()
	node, other := filepath.Join(dir, "node"), filepath.Join(dir, "other")
	sandbox := filepath.Join(dir, "sandbox") // another path of the same namespace
	for _, p := range []string{node, other} {
		if err := os.WriteFile(p, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Link(node, sandbox); err != nil {
		t.Fatal(err)
	}
	const (
		newProc  = `{"destination":"/proc","options":["nosuid","noexec","nodev"],"source":"proc","type":"proc"}`
		nodeProc = `{"destination":"/proc","options":["rbind","nosuid","noexec","nodev"],"source":"/proc","type":"bind"}`
	)
	for _, tc := range []struct{ name, pid, wantPID, wantProc string }{
		{"a pod", `,{"type":"pid"}`, `,{"type":"pid"}`, newProc},
		{"a container of a pod", `,{"path":"` + other + `","type":"pid"}`, `,{"path":"` + other + `","type":"pid"}`, newProc},
		{"a pod with hostPID", "", "", nodeProc},
		{"a container of a pod with hostPID", `,{"path":"` + sandbox + `","type":"pid"}`, "", nodeProc},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec := func(sysfs, pid, proc string) string {
				return `{"linux":{"namespaces":[{"type":"ipc"}` + pid + `,{"type":"mount"}],"resources":{"memory":{"limit":9007199254740993}}},` +
					`"mounts":[` + proc + `,{"destination":"/sys","options":["nosuid","` + sysfs + `"],"source":"sysfs","type":"sysfs"}]}`
			}
			bundle := t.TempDir()
			config := filepath.Join(bundle, "config.json")
			if err := os.WriteFile(config, []byte(spec("rw", tc.pid, newProc)), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := adaptBundle(bundle, node); err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(config)
			if err != nil {
				t.Fatal(err)
			}
			if want := spec("ro", tc.wantPID, tc.wantProc); string(got) != want || !json.Valid(got) {
				t.Errorf("got  %s\nwant %s", got, want)
			}
		})
	}
}
