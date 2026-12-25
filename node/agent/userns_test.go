package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestUDPForwards(t *testing.T) {
	for _, c := range []struct {
		port      int
		container bool
		want      string
	}{
		{50001, true, "50001,8472"},
		{50001, false, "50001"},
		{0, true, "8472"},
		{0, false, "none"},
	} {
		if got := udpForwards(c.port, c.container); got != c.want {
			t.Errorf("udpForwards(%d, %v) = %q, want %q", c.port, c.container, got, c.want)
		}
	}
}

func TestOnContainerNetwork(t *testing.T) {
	for _, c := range []struct {
		name string
		// name of the interface: ifindex, iflink
		interfaces map[string][2]string
		want       bool
	}{
		{"docker", map[string][2]string{"lo": {"1", "1"}, "eth0": {"2", "15"}}, true},
		{"docker with tunnel devices", map[string][2]string{"lo": {"1", "1"}, "tunl0": {"2", "0"}, "eth0": {"3", "15"}}, true},
		{"two networks", map[string][2]string{"lo": {"1", "1"}, "eth0": {"2", "15"}, "eth1": {"3", "17"}}, true},
		{"host", map[string][2]string{"lo": {"1", "1"}, "ens3": {"2", "2"}, "docker0": {"3", "3"}, "veth12": {"15", "2"}}, false},
		{"none", map[string][2]string{"lo": {"1", "1"}}, false},
	} {
		dir := t.TempDir()
		for name, v := range c.interfaces {
			if err := os.Mkdir(filepath.Join(dir, name), 0o755); err != nil {
				t.Fatal(err)
			}
			for i, file := range []string{"ifindex", "iflink"} {
				if err := os.WriteFile(filepath.Join(dir, name, file), []byte(v[i]+"\n"), 0o644); err != nil {
					t.Fatal(err)
				}
			}
		}
		if err := os.WriteFile(filepath.Join(dir, "bonding_masters"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
		if got := onContainerNetwork(dir); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}
