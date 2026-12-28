package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/netip"
	"os"
	"strings"
	"time"
)

const dnsTimeout = 4 * time.Second // the pod waits 5

// nameServer returns the address of the name server: s, or the one of this computer.
func nameServer(s string) (string, error) {
	if s == "" {
		f, err := os.Open("/etc/resolv.conf")
		if err != nil {
			return "", fmt.Errorf("no name server, set -dns: %w", err)
		}
		defer f.Close()
		for sc := bufio.NewScanner(f); sc.Scan(); {
			if w := strings.Fields(sc.Text()); len(w) > 1 && w[0] == "nameserver" {
				s = w[1]
				break
			}
		}
		if s == "" {
			return "", errors.New("/etc/resolv.conf has no name server, set -dns")
		}
	}
	if a, err := netip.ParseAddr(s); err == nil {
		return netip.AddrPortFrom(a, 53).String(), nil
	}
	if _, err := netip.ParseAddrPort(s); err != nil {
		return "", fmt.Errorf("-dns %q: want IP[:port]", s)
	}
	return s, nil
}

// resolve sends a DNS message to the name server over the protocol that the pod uses, and returns
// the answer as it is: when it is too large for UDP, the pod asks again over TCP.
func resolve(ctx context.Context, server string, proto byte, query []byte) ([]byte, error) {
	if len(query) < 12 || len(query) > math.MaxUint16 {
		return nil, errors.New("no DNS message")
	}
	ctx, cancel := context.WithTimeout(ctx, dnsTimeout)
	defer cancel()
	network := "udp"
	if proto == protoTCP {
		network = "tcp"
	}
	c, err := (&net.Dialer{}).DialContext(ctx, network, server)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	defer context.AfterFunc(ctx, func() { c.Close() })()
	if proto == protoTCP {
		if _, err := c.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(query))), query...)); err != nil {
			return nil, err
		}
		var size [2]byte
		if _, err := io.ReadFull(c, size[:]); err != nil {
			return nil, err
		}
		answer := make([]byte, binary.BigEndian.Uint16(size[:]))
		_, err := io.ReadFull(c, answer)
		return answer, err
	}
	if _, err := c.Write(query); err != nil {
		return nil, err
	}
	b := make([]byte, math.MaxUint16)
	for {
		n, err := c.Read(b)
		if err != nil {
			return nil, err
		}
		if n >= 12 && b[0] == query[0] && b[1] == query[1] { // the ID
			return b[:n], nil
		}
	}
}
