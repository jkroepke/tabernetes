package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSubnetEnv(t *testing.T) {
	// the ConfigMap of the addon: a new option there needs a look at subnetEnv
	addon, err := os.ReadFile("../../k8s/tabernetes/addons/flannel.yaml")
	if err != nil {
		t.Fatal(err)
	}
	_, conf, _ := strings.Cut(string(addon), "  net-conf.json: |\n")
	conf, _, _ = strings.Cut(conf, "\nkind: ")
	for _, c := range []struct{ name, conf, cidr, want string }{
		{"the addon", conf, "10.244.3.0/24", "FLANNEL_NETWORK=10.244.0.0/16\nFLANNEL_SUBNET=10.244.3.1/24\nFLANNEL_MTU=65486\nFLANNEL_IPMASQ=true\n"},
		{"another backend", strings.Replace(conf, "vxlan", "host-gw", 1), "10.244.3.0/24", ""},
		{"an option more", strings.Replace(conf, `"vxlan"`, `"vxlan", "MTU": 1400`, 1), "10.244.3.0/24", ""},
		{"no pod CIDR", conf, "", ""},
	} {
		path := filepath.Join(t.TempDir(), "net-conf.json")
		if err := os.WriteFile(path, []byte(c.conf), 0o644); err != nil {
			t.Fatal(err)
		}
		if env, err := subnetEnv(path, c.cidr, "lo"); env != c.want || (err == nil) != (c.want != "") {
			t.Errorf("%s: %q, %v", c.name, env, err)
		}
	}
}

func TestCopyCNI(t *testing.T) {
	tmp := t.TempDir()
	dir, ready, env := filepath.Join(tmp, "net.d"), filepath.Join(tmp, "ready"), filepath.Join(tmp, "subnet.env")
	write := func(path, text string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// after a round, ready has the files of want and no others
	check := func(step string, want map[string]string) {
		t.Helper()
		n, err := copyCNI(dir, ready, env)
		if err != nil || n != len(want) {
			t.Fatalf("%s: got %d files and %v, want %d", step, n, err, len(want))
		}
		entries, err := os.ReadDir(ready)
		if err != nil || len(entries) != len(want) {
			t.Fatalf("%s: got %v and %v, want %v", step, entries, err, want)
		}
		for name, text := range want {
			if b, err := os.ReadFile(filepath.Join(ready, name)); err != nil || string(b) != text {
				t.Errorf("%s: %s is %q (%v), want %q", step, name, b, err, text)
			}
		}
	}
	const flannel, other = `{"plugins": [{"type": "flannel"}, {"type": "portmap"}]}`, `{"plugins": [{"type": "bridge"}]}`

	check("a new node", nil)
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(dir, "10-flannel.conflist"), flannel)
	check("flannel is not up yet", nil)
	write(filepath.Join(dir, "20-other.conflist"), other)
	check("another plugin does not wait for flannel", map[string]string{"20-other.conflist": other})
	write(env, "FLANNEL_MTU=1450\n")
	check("flannel is up", map[string]string{"10-flannel.conflist": flannel, "20-other.conflist": other})
	write(filepath.Join(dir, "20-other.conflist"), other+"\n")
	check("a new text", map[string]string{"10-flannel.conflist": flannel, "20-other.conflist": other + "\n"})
	if err := os.Remove(filepath.Join(dir, "20-other.conflist")); err != nil {
		t.Fatal(err)
	}
	check("a plugin that is gone", map[string]string{"10-flannel.conflist": flannel})
}
