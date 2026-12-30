package main

// Without CAP_SYS_ADMIN (docker run without --privileged and without
// --cap-add SYS_ADMIN), the agent runs itself again in new user, mount,
// network, cgroup, UTS and IPC namespaces. In there it is root with all capabilities,
// but only over its own namespaces. pasta connects the new network namespace
// to the container's network and forwards the WebRTC and VXLAN UDP ports.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"syscall"

	"github.com/vishvananda/netlink"
	"golang.org/x/sys/unix"
)

const usernsEnv = "TABERNETES_USERNS"

// inUserNS is true in the agent that runs in its own user namespace.
var inUserNS = os.Getenv(usernsEnv) != ""

// hasCapSysAdmin reports whether CAP_SYS_ADMIN is in the effective set.
func hasCapSysAdmin() bool {
	status, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return false
	}
	for line := range strings.Lines(string(status)) {
		if v, ok := strings.CutPrefix(line, "CapEff:"); ok {
			caps, err := strconv.ParseUint(strings.TrimSpace(v), 16, 64)
			const capSysAdmin = 21
			return err == nil && caps&(1<<capSysAdmin) != 0
		}
	}
	return false
}

// runInUserNS starts the agent again in new namespaces, connects the network
// with pasta and returns the exit code of the agent in there.
func runInUserNS(udpPort int) int {
	r, w, err := os.Pipe()
	if err != nil {
		log.Fatal(err)
	}
	cmd := exec.Command("/proc/self/exe", os.Args[1:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	cmd.Env = append(os.Environ(), usernsEnv+"=1")
	cmd.ExtraFiles = []*os.File{r} // fd 3: closed when the network is ready
	// uid and gid 0-65535 stay the same, so files keep their owners. Root in
	// there has capabilities only over the new namespaces.
	ids := []syscall.SysProcIDMap{{ContainerID: 0, HostID: 0, Size: 65536}}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		// Pods with hostNetwork or hostIPC join these, so they must belong
		// to the new user namespace.
		Cloneflags: syscall.CLONE_NEWUSER | syscall.CLONE_NEWNS | syscall.CLONE_NEWNET |
			syscall.CLONE_NEWCGROUP | syscall.CLONE_NEWUTS | syscall.CLONE_NEWIPC,
		UidMappings:                ids,
		GidMappings:                ids,
		GidMappingsEnableSetgroups: true,
	}
	if err := startOwn(cmd); err != nil {
		log.Fatalf("user namespace: %v (needs --security-opt seccomp=unconfined)", err)
	}
	r.Close()

	interfaces, err := net.Interfaces()
	if err != nil {
		log.Printf("interfaces: %v", err)
	}
	udp := udpForwards(udpPort, onContainerNetwork(interfaces, interfaceDriver))
	args := []string{"--runas", "0", "--config-net", "--quiet",
		"-u", udp, "-t", "none", "-T", "none", "-U", "none"}
	if addr := containerAddress(netlink.RouteList, netlink.AddrList); addr != "" {
		args = append(args, "-a", addr)
	}
	resolv, _ := os.ReadFile(resolvConf)
	if _, server := forwardDNS(string(resolv)); server != "" {
		args = append(args, "--dns-forward", dnsForward, "--dns-host", server)
	}
	// pasta copies the container's address and routes into the namespace,
	// NATs outgoing traffic and forwards the UDP ports. It ends when the
	// namespace is gone.
	pasta := exec.Command("pasta", append(args, strconv.Itoa(cmd.Process.Pid))...)
	pasta.Stdout, pasta.Stderr = os.Stderr, os.Stderr
	if err := pasta.Run(); err != nil {
		_ = cmd.Process.Kill()
		log.Fatalf("pasta: %v (needs --device /dev/net/tun)", err)
	}
	w.Close()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		for s := range sig {
			_ = cmd.Process.Signal(s)
		}
	}()
	reapOrphans(context.Background()) // pasta has started, and nothing else will
	if err := waitOwn(cmd); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return exit.ExitCode()
		}
		log.Print(err)
		return 1
	}
	return 0
}

const (
	resolvConf = "/etc/resolv.conf"
	// dnsForward is an address that pasta answers for: it sends DNS on to a
	// server that the new network namespace cannot reach itself.
	dnsForward = "169.254.0.53"
)

// forwardDNS replaces the DNS server that the new network namespace cannot
// reach with dnsForward, and returns it: one on loopback, like that of Docker
// for a network that the user created.
// pasta forwards to one server, so further ones like it are left out.
func forwardDNS(resolv string) (conf, server string) {
	var b strings.Builder
	for line := range strings.Lines(resolv) {
		if f := strings.Fields(line); len(f) > 1 && f[0] == "nameserver" {
			ip, err := netip.ParseAddr(f[1])
			if err == nil && ip.Is4() && ip.IsLoopback() {
				if server != "" {
					continue
				}
				server = f[1]
				line = "nameserver " + dnsForward + "\n"
			}
		}
		b.WriteString(line)
	}
	return b.String(), server
}

// mountResolvConf hides the resolv.conf of the container behind one with
// dnsForward, for containerd, the kubelet and CoreDNS.
func mountResolvConf() error {
	resolv, err := os.ReadFile(resolvConf)
	if err != nil {
		return err
	}
	conf, server := forwardDNS(string(resolv))
	if server == "" {
		return nil
	}
	const file = "/run/tabernetes/resolv.conf"
	if err := writeFile(file, conf, 0o644); err != nil {
		return err
	}
	return syscall.Mount(file, resolvConf, "", syscall.MS_BIND, "")
}

// vxlanPort is where flannel takes the packets of the pods on other nodes.
const vxlanPort = 8472

// containerAddress is the -a of pasta: the address of the interface with the
// default route. Without -a, pasta forwards to the source address that it saw
// last. A pod that sends to an address without a route (the one of a tab pod)
// is not masqueraded, so new flows to this node (VXLAN, WebRTC) went to the
// address of that pod and got lost.
// With -a, the namespace gets only this address, so it is left out if there are
// more.
func containerAddress(
	routeList func(netlink.Link, int) ([]netlink.Route, error),
	addrList func(netlink.Link, int) ([]netlink.Addr, error),
) string {
	routes, err := routeList(nil, netlink.FAMILY_V4)
	if err != nil {
		log.Printf("routes: %v", err)
	}
	link := 0
	for _, r := range routes {
		if r.Dst != nil {
			if ones, _ := r.Dst.Mask.Size(); ones != 0 {
				continue
			}
		}
		if r.LinkIndex == 0 || link != 0 && link != r.LinkIndex {
			return "" // several, pasta chooses
		}
		link = r.LinkIndex
	}
	if link == 0 {
		return ""
	}
	addrs, err := addrList(&netlink.Device{LinkAttrs: netlink.LinkAttrs{Index: link}}, netlink.FAMILY_V4)
	if err != nil || len(addrs) != 1 {
		return ""
	}
	return addrs[0].IPNet.String()
}

// udpForwards is the -u of pasta: the WebRTC port and, for other nodes on the
// same Docker network, the one of flannel. VXLAN has no authentication, so
// only the container network may reach it: docker run does not publish it, and
// with the network of the host pasta would open it there.
func udpForwards(webRTC int, containerNetwork bool) string {
	var ports []string
	if webRTC > 0 {
		ports = append(ports, strconv.Itoa(webRTC))
	}
	if containerNetwork {
		ports = append(ports, strconv.Itoa(vxlanPort))
	}
	if len(ports) == 0 {
		return "none"
	}
	return strings.Join(ports, ",")
}

// onContainerNetwork tells the bridge network of a container from the network
// of the host and from macvlan and ipvlan, which put a container on the LAN:
// every interface that is up is one end of a pair (veth).
func onContainerNetwork(interfaces []net.Interface, driver func(name string) string) bool {
	found := false
	for _, i := range interfaces {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 {
			continue
		}
		if driver(i.Name) != "veth" {
			return false
		}
		found = true
	}
	return found
}

// interfaceDriver is the driver of a network interface, as ethtool -i shows it.
func interfaceDriver(name string) string {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return ""
	}
	defer unix.Close(fd)
	info, err := unix.IoctlGetEthtoolDrvinfo(fd, name)
	if err != nil {
		return ""
	}
	return unix.ByteSliceToString(info.Driver[:])
}

// setupUserNS runs first in the agent in the new namespaces: it waits for
// the network and mounts the file systems that belong to the namespaces.
func setupUserNS() error {
	ready := os.NewFile(3, "ready")
	_, _ = ready.Read(make([]byte, 1)) // EOF when pasta is done
	ready.Close()

	if err := syscall.Mount("", "/", "", syscall.MS_REC|syscall.MS_PRIVATE, ""); err != nil {
		return fmt.Errorf("make / private: %w", err)
	}
	const flags = syscall.MS_NOSUID | syscall.MS_NODEV | syscall.MS_NOEXEC
	// sysfs for the new network namespace. The kernel refuses it when the
	// container's /sys hides parts of it, then the old one stays.
	if err := syscall.Mount("sysfs", "/sys", "sysfs", flags|syscall.MS_RDONLY, ""); err != nil {
		log.Printf("sysfs: %v (keeping the container's /sys)", err)
	}
	// A cgroup2 mount of the new cgroup namespace, writable for the kubelet.
	if err := syscall.Mount("cgroup2", "/sys/fs/cgroup", "cgroup2", flags, ""); err != nil {
		return fmt.Errorf("cgroup2: %w", err)
	}
	if err := mountResolvConf(); err != nil {
		return fmt.Errorf("%s: %w", resolvConf, err)
	}
	return nil
}
