// tabernetes joins a Kubernetes node to a tabernetes control plane running in a
// web browser. The connection to the browser is a WebRTC peer connection;
// every TCP connection is carried by its own data channel.
package main

import (
	"bufio"
	"bytes"
	"compress/flate"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/jkroepke/tabernetes/backend/gateway"
	"github.com/jkroepke/tabernetes/backend/mirror"
	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
	"github.com/vishvananda/netlink"
)

const apiserverIP = "100.80.0.1"

type offerToken struct {
	V      int    `json:"v"`
	Name   string `json:"n"`
	IP     string `json:"ip"`
	Token  string `json:"t"`
	CA     string `json:"ca"`
	SDP    string `json:"sdp"`
	Port   int    `json:"p"`
	Server string `json:"s,omitempty"`
	// A paired node (join --keep) has no offer: the tabs send theirs
	// through the relay (relay.go), to the topic, sealed with the key.
	Relay string `json:"ru,omitempty"`
	Topic string `json:"rt,omitempty"`
	Key   string `json:"k,omitempty"`
	// Kind "kubectl": no node, the agent forwards a port to the
	// kube-apiserver for a kubectl outside the browser (join --kubectl).
	// Kind "vm": a node in a VM of the browser, without WebRTC (vm.go).
	Kind string `json:"kind,omitempty"`
	// Mirrors are the registries that the page has a mirror for (docker.io,
	// ghcr.io), for a node of the kind "vm": it has no other way to a registry.
	Mirrors []string `json:"m,omitempty"`
	// Flannel has the configuration of flannel, for a node of the kind "vm".
	Flannel flannelFiles `json:"f,omitzero"`
}

// paired: the node stays when its tabs are gone and waits for new offers.
func (t offerToken) paired() bool { return t.SDP == "" && t.Key != "" }

type answerToken struct {
	V   int    `json:"v"`
	SDP string `json:"sdp"`
}

func encode(v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	var buf bytes.Buffer
	w, _ := flate.NewWriter(&buf, flate.BestCompression)
	w.Write(raw)
	w.Close()
	return base64.RawURLEncoding.EncodeToString(buf.Bytes()), nil
}

func decode(s string, v any) error {
	s = strings.TrimSpace(s)
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(s, "="))
	if err != nil {
		return fmt.Errorf("token is not valid base64url: %w", err)
	}
	raw, err := io.ReadAll(flate.NewReader(bytes.NewReader(b)))
	if err != nil {
		return fmt.Errorf("token is corrupt: %w", err)
	}
	return json.Unmarshal(raw, v)
}

func main() {
	if filepath.Base(os.Args[0]) == filepath.Base(runcWrapper) {
		runRuncWrapper(os.Args[1:])
		return
	}
	if len(os.Args) > 1 && os.Args[1] == "leader" {
		if err := runLeader(os.Args[2:]); err != nil {
			log.Fatal(err)
		}
		return
	}
	stun := flag.String("stun", "stun:stun.l.google.com:19302", "STUN server, empty to disable")
	noKubelet := flag.Bool("no-kubelet", false, "only run the tunnel (for testing)")
	advertise := flag.String("advertise", "127.0.0.1", "extra host ICE candidate addresses, comma separated (for docker -p port mappings), empty to disable")
	listen := flag.String("listen", "", "kubectl: the address for kubectl (default :6443 in a container, else 127.0.0.1:6443)")
	gatewayAllow := flag.String("gateway-allow", "", "private networks that the pods in the browser may reach through this node, CIDR[:port], comma separated")
	flag.Usage = func() {
		fmt.Fprintf(os.Stderr, "usage: tabernetes [flags] join <token>\n       tabernetes [flags] kubectl <token>\n")
		flag.PrintDefaults()
	}
	flag.Parse()
	args := flag.Args()
	if len(args) == 1 {
		args = []string{"join", args[0]}
	}
	if len(args) != 2 || args[0] != "join" && args[0] != "kubectl" {
		flag.Usage()
		os.Exit(2)
	}
	var tok offerToken
	if err := decode(args[1], &tok); err != nil {
		log.Fatal(err)
	}
	if tok.V != 1 {
		log.Fatalf("unsupported token version %d", tok.V)
	}
	if (args[0] == "kubectl") != (tok.Kind == "kubectl") {
		log.Fatalf("this token is for %q, not %q", map[bool]string{true: "kubectl", false: "join"}[tok.Kind == "kubectl"], args[0])
	}
	if tok.Kind == "kubectl" {
		if isGone(tok.Topic) {
			log.Printf("the cluster of %s is gone. Remove this container: docker rm -f tabernetes-%s", tok.Name, tok.Name)
			idleGone()
		}
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		runKubectl(ctx, cancel, tok, *stun, *advertise, *listen)
		return
	}

	if tok.Kind == "vm" {
		ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
		defer cancel()
		if err := runVM(ctx, tok); err != nil {
			log.Fatal(err)
		}
		<-ctx.Done()
		return
	}

	if tok.paired() && isGone(tok.Topic) {
		// docker restarted the container of a node whose cluster is gone.
		log.Printf("the cluster of %s is gone. Remove this container: docker rm -f tabernetes-%s", tok.Name, tok.Name)
		idleGone()
	}

	if inUserNS {
		if err := setupUserNS(); err != nil {
			log.Fatal(err)
		}
	} else if !*noKubelet && !hasCapSysAdmin() {
		code := runInUserNS(tok.Port)
		if code == goneExit {
			idleGone()
		}
		os.Exit(code)
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	reapOrphans(ctx)

	m, err := newMesh(ctx, cancel, tok, *stun, *advertise)
	if err != nil {
		log.Fatal(err)
	}
	defer m.close()
	if !*noKubelet {
		if m.pods, err = startPodNet(ctx, tok.IP); err != nil {
			log.Printf("the pods here and those in browsers do not reach each other: %v", err)
		}
	}
	if m.gateway = newGateway(*gatewayAllow); m.gateway != nil {
		m.mirror = mirror.Open(m.gateway.Rules.Dial)
	}
	if tok.paired() {
		runPaired(ctx, m, tok, !*noKubelet)
		return
	}
	pc, err := m.newPeer()
	if err != nil {
		log.Fatal(err)
	}
	connected := make(chan struct{})
	var once sync.Once
	m.add(pc, func() { once.Do(func() { close(connected) }) })

	sdp, err := answerOffer(ctx, pc, tok.SDP)
	if err != nil {
		log.Fatal(err)
	}
	answer, err := encode(answerToken{V: 1, SDP: sdp})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Printf("\n\033[1mPaste this into the browser terminal:\033[0m\n\naccept %s\n\n", answer)

	select {
	case <-connected:
	case <-time.After(10 * time.Minute):
		log.Fatal("timed out waiting for the browser")
	case <-ctx.Done():
		return
	}
	log.Printf("connected to the control plane in the browser, joining as %s (%s)", tok.Name, tok.IP)
	startNode(ctx, m, tok, !*noKubelet)
	<-ctx.Done()
	// Ctrl-C or docker stop: the node leaves the cluster now, not when the
	// last tab closes. A paired node (join --keep) stays: docker stop and
	// a restart of the host are no goodbye.
	m.bye()
}

// bye tells the tabs that the node stops: a data channel "bye" to each.
// The tab removes the node and its pods (join.ts).
func (m *mesh) bye() {
	var wg sync.WaitGroup
	for _, pc := range m.connected() {
		dc, err := pc.CreateDataChannel("bye", nil)
		if err != nil {
			continue
		}
		wg.Add(1)
		opened := make(chan struct{})
		dc.OnOpen(func() { close(opened) })
		go func() {
			defer wg.Done()
			select {
			case <-opened:
				// let the tab see it open before the connection closes
				time.Sleep(200 * time.Millisecond)
			case <-time.After(2 * time.Second):
			}
		}()
	}
	wg.Wait()
	log.Print("left the cluster")
}

// startNode forwards the kube-apiserver addresses to the browser and starts
// containerd and the kubelet.
func startNode(ctx context.Context, m *mesh, tok offerToken, kubelet bool) {
	if kubelet {
		for _, ip := range []string{apiserverIP, tok.IP} {
			if err := addLoopbackIP(ip); err != nil {
				log.Fatalf("adding %s to lo: %v", ip, err)
			}
		}
	}
	for _, addr := range []string{"127.0.0.1:6443", apiserverIP + ":6443"} {
		l, err := net.Listen("tcp", addr)
		if err != nil {
			log.Printf("listen %s: %v", addr, err)
			continue
		}
		go m.serve(ctx, l)
	}
	if kubelet {
		if err := runNode(ctx, tok); err != nil {
			log.Fatal(err)
		}
	}
}

// runKubectl forwards a local port to the kube-apiserver in the browser and
// prints a kubeconfig for it on stdout (the logs go to stderr), so that
// "docker logs <name> 2>/dev/null" is the kubeconfig. The certificate of
// the kube-apiserver is valid for 127.0.0.1.
func runKubectl(ctx context.Context, cancel context.CancelFunc, tok offerToken, stun, advertise, listen string) {
	if !tok.paired() {
		log.Fatal("a kubectl token needs a relay")
	}
	if listen == "" {
		listen = "127.0.0.1:6443"
		if _, err := os.Stat("/.dockerenv"); err == nil {
			listen = ":6443" // docker -p reaches the container, not its 127.0.0.1
		}
	}
	m, err := newMesh(ctx, cancel, tok, stun, advertise)
	if err != nil {
		log.Fatal(err)
	}
	defer m.close()
	r, err := newRelay(tok.Relay, tok.Topic, tok.Key)
	if err != nil {
		log.Fatal(err)
	}
	l, err := net.Listen("tcp", listen)
	if err != nil {
		log.Fatal(err)
	}
	go m.serve(ctx, l)
	r.gone = func() { clusterGone(tok) }
	m.lost = r.renew
	fmt.Print(kubeconfig(tok, l.Addr().(*net.TCPAddr).Port))
	log.Printf("%s forwards %s to the kube-apiserver in the browser, offers come through %s", tok.Name, listen, tok.Relay)
	r.serve(ctx, m.answerRelay(ctx))
}

func kubeconfig(tok offerToken, port int) string {
	ca := base64.StdEncoding.EncodeToString([]byte(tok.CA))
	return fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: tabernetes
  cluster:
    server: https://127.0.0.1:%d
    certificate-authority-data: %s
contexts:
- name: tabernetes
  context: {cluster: tabernetes, user: %s}
current-context: tabernetes
users:
- name: %s
  user: {token: %s}
`, port, ca, tok.Name, tok.Name, tok.Token)
}

// answerRelay answers an offer from the relay: with a new peer, or with the one that the offer belongs to. After an
// outage a tab offers its connection again (ICE restart, restart in web/src/join.ts), and the data channels go on.
func (m *mesh) answerRelay(ctx context.Context) func(string) (string, error) {
	return func(offer string) (string, error) {
		if pc := m.peerOf(offer); pc != nil {
			m.restarts.Lock() // the next offer of an impatient tab waits
			defer m.restarts.Unlock()
			return answerOffer(ctx, pc, offer)
		}
		pc, err := m.newPeer()
		if err != nil {
			return "", err
		}
		m.add(pc, nil)
		sdp, err := answerOffer(ctx, pc, offer)
		if err != nil {
			pc.Close()
		}
		return sdp, err
	}
}

// runPaired runs a paired node: it starts at once and lives on without a
// tab. The kubelet retries until a tab connects; the container restarts
// with the same token (docker run --restart) and keeps its certificate.
func runPaired(ctx context.Context, m *mesh, tok offerToken, kubelet bool) {
	r, err := newRelay(tok.Relay, tok.Topic, tok.Key)
	if err != nil {
		log.Fatal(err)
	}
	// The kubelet and containerd end with nodeCtx (supervise), before
	// idleGone ends the pods.
	nodeCtx, stopNode := context.WithCancel(ctx)
	defer stopNode()
	m.lost = r.renew
	r.gone = func() {
		stopNode()
		clusterGone(tok)
	}
	startNode(nodeCtx, m, tok, kubelet)
	log.Printf("%s (%s) waits for the browser, offers come through %s", tok.Name, tok.IP, tok.Relay)
	r.serve(ctx, m.answerRelay(ctx))
}

// A paired node lives without a tab, so it does not end when the
// connections close. poweroff, reboot and unjoin in the browser send
// "gone" through the relay instead: the pairing and the CA of the node are
// gone with the cluster, no tab will dial it again.

// goneExit is the exit code of the agent in the user namespace
// (runInUserNS) when the cluster is gone.
const goneExit = 3

// goneFile is in the volume of the image, so it survives a restart of the
// container (docker run --restart unless-stopped).
const goneFile = "/var/lib/containerd/tabernetes-gone"

func isGone(topic string) bool {
	b, err := os.ReadFile(goneFile)
	return err == nil && strings.TrimSpace(string(b)) == topic
}

var goneOnce sync.Once

// clusterGone stops the node: its kubelet, containerd and pods end.
func clusterGone(tok offerToken) {
	goneOnce.Do(func() {
		if err := os.WriteFile(goneFile, []byte(tok.Topic+"\n"), 0o644); err != nil {
			log.Printf("remembering that the cluster is gone: %v", err)
		}
		log.Printf("the cluster of %s is gone (poweroff, reboot or unjoin in the browser), the node stops. Remove this container: docker rm -f tabernetes-%s", tok.Name, tok.Name)
		if inUserNS {
			os.Exit(goneExit) // the agent outside ends the rest (idleGone)
		}
		idleGone()
	})
}

// idleGone ends every other process of the container and waits for docker
// stop or docker rm. An exit would only make docker start the container
// again (--restart unless-stopped). Outside of a container (not PID 1) it
// exits: the kubelet and containerd end with it (supervise).
func idleGone() {
	if os.Getpid() != 1 {
		os.Exit(0)
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	syscall.Kill(-1, syscall.SIGKILL) // all processes but PID 1
	go func() {
		// PID 1 reaps the orphans.
		for {
			var ws syscall.WaitStatus
			if _, err := syscall.Wait4(-1, &ws, 0, nil); err == syscall.ECHILD {
				time.Sleep(time.Second)
			}
		}
	}()
	<-sig
	os.Exit(0)
}

// mesh is the set of WebRTC peer connections to the browser: one to every
// tab of the page. The first one comes from the token. Every further tab
// sends its offer through a peer that is already connected (a data channel
// "signal"), so the node lives on as long as one of the tabs is open. The
// agent ends once no peer is left.
type mesh struct {
	ctx    context.Context
	cancel context.CancelFunc
	api    *webrtc.API
	cfg    webrtc.Configuration
	mux    ice.UDPMux

	mu    sync.Mutex
	peers map[*webrtc.PeerConnection]bool // connected
	next  int

	streams atomic.Uint32 // the channels to the kube-apiserver so far

	restarts sync.Mutex // answerRelay
	lost     func()     // a tab is out of reach, nil: nobody wants to know

	// paired: the agent does not end without tabs (join --keep).
	paired bool
	// gateway opens the connections of the pods in the browsers (gateway.go), nil: this agent is none.
	gateway *gateway.Config
	// mirror gets images for the page (mirror.go). It is there when gateway is.
	mirror http.Handler
	// pods is the way to the pods in the browsers (podnet.go), nil: there is none.
	pods *podNet
}

func newMesh(ctx context.Context, cancel context.CancelFunc, tok offerToken, stun, advertise string) (*mesh, error) {
	m := &mesh{ctx: ctx, cancel: cancel, peers: map[*webrtc.PeerConnection]bool{}, paired: tok.paired()}
	se := webrtc.SettingEngine{}
	// The ICE checks start with the answer, but the browser only joins them
	// once the "accept" line is pasted. pion gives up after 30s by default;
	// wait as long as for the browser in main. Through the relay, the tab
	// has the answer at once. A peer that lost its tab waits for it: the TCP connections to the
	// pods go on when it is back.
	failed := 10 * time.Minute
	if m.paired {
		failed = peerTimeout
	}
	se.SetICETimeouts(10*time.Second, failed, 2*time.Second)
	se.DetachDataChannels()
	// Writes wait until SCTP has sent what is queued. Without it a fast
	// sender (kubectl logs -f, kubectl cp) queues without limit in memory.
	se.EnableDataChannelBlockWrite(true)
	// SCTP tries again after 1, 2, 4... up to 60 s. That long after an outage nothing would come.
	se.SetSCTPRTOMax(5 * time.Second)
	if tok.Port > 0 {
		// One socket for host and STUN candidates on the fixed port that
		// `docker run -p` publishes. A port range of one port would make every
		// further candidate (the advertised address, STUN) fail to bind. The
		// peers of all tabs share it.
		conn, err := net.ListenUDP("udp4", &net.UDPAddr{Port: tok.Port})
		if err != nil {
			return nil, err
		}
		m.mux = ice.NewUniversalUDPMuxDefault(ice.UniversalUDPMuxParams{UDPConn: conn})
		se.SetICEUDPMux(m.mux)
	}
	if advertise != "" {
		if err := se.SetICEAddressRewriteRules(webrtc.ICEAddressRewriteRule{
			External:        strings.Split(advertise, ","),
			AsCandidateType: webrtc.ICECandidateTypeHost,
			Mode:            webrtc.ICEAddressRewriteAppend,
		}); err != nil {
			return nil, err
		}
	}
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	m.api = webrtc.NewAPI(webrtc.WithSettingEngine(se))
	if stun != "" {
		m.cfg.ICEServers = []webrtc.ICEServer{{URLs: []string{stun}}}
	}
	return m, nil
}

func (m *mesh) newPeer() (*webrtc.PeerConnection, error) {
	return m.api.NewPeerConnection(m.cfg)
}

// peerTimeout is how long a paired node keeps a peer without its tab: LOST in web/src/join.ts.
const peerTimeout = 5 * time.Minute

var fingerprintRE = regexp.MustCompile(`(?m)^a=fingerprint:(.+)$`)

// fingerprint is that of the certificate in sdp. A browser makes one for each connection.
func fingerprint(sdp string) string {
	if f := fingerprintRE.FindStringSubmatch(sdp); f != nil {
		return strings.TrimSpace(f[1])
	}
	return ""
}

// peerOf returns the peer that offer is a further one for, or nil.
func (m *mesh) peerOf(offer string) *webrtc.PeerConnection {
	f := fingerprint(offer)
	if f == "" {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for pc := range m.peers {
		if r := pc.RemoteDescription(); r != nil && fingerprint(r.SDP) == f {
			return pc
		}
	}
	return nil
}

// add watches pc: onConnected runs once it is connected, and the agent ends
// when the last peer fails or closes.
func (m *mesh) add(pc *webrtc.PeerConnection, onConnected func()) {
	m.mu.Lock()
	m.next++
	n := m.next
	m.peers[pc] = false
	m.mu.Unlock()
	pc.OnDataChannel(func(dc *webrtc.DataChannel) { m.onDataChannel(dc) })
	pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) {
		m.mu.Lock()
		defer m.mu.Unlock()
		if _, ok := m.peers[pc]; !ok {
			return
		}
		log.Printf("webrtc: tab %d %s", n, s)
		switch s {
		case webrtc.PeerConnectionStateConnected:
			m.peers[pc] = true
			if onConnected != nil {
				go onConnected()
			}
		case webrtc.PeerConnectionStateDisconnected:
			// A closed tab may end here without a goodbye, and ICE only
			// gives up on it after minutes. Without any connected tab for
			// a while, the browser is gone.
			m.peers[pc] = false
			if m.lost != nil {
				m.lost()
			}
			if !m.paired {
				go m.orphaned()
			}
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			delete(m.peers, pc)
			go pc.Close()
			if len(m.peers) == 0 && !m.paired {
				log.Print("webrtc: no tab is left")
				m.cancel()
			}
		}
	})
}

// orphanTimeout is how long the agent waits for a tab when none is
// connected any more.
const orphanTimeout = 30 * time.Second

func (m *mesh) orphaned() {
	select {
	case <-m.ctx.Done():
		return
	case <-time.After(orphanTimeout):
	}
	if len(m.connected()) == 0 {
		log.Printf("webrtc: no tab connected for %s", orphanTimeout)
		m.cancel()
	}
}

// connected returns the connected peers.
func (m *mesh) connected() []*webrtc.PeerConnection {
	m.mu.Lock()
	defer m.mu.Unlock()
	var c []*webrtc.PeerConnection
	for pc, ok := range m.peers {
		if ok {
			c = append(c, pc)
		}
	}
	return c
}

func (m *mesh) close() {
	m.mu.Lock()
	peers := m.peers
	m.peers = map[*webrtc.PeerConnection]bool{}
	m.mu.Unlock()
	for pc := range peers {
		pc.Close()
	}
	if m.mux != nil {
		m.mux.Close()
	}
}

func answerOffer(ctx context.Context, pc *webrtc.PeerConnection, sdp string) (string, error) {
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sdp}); err != nil {
		return "", fmt.Errorf("invalid offer: %w", err)
	}
	ans, err := pc.CreateAnswer(nil)
	if err != nil {
		return "", err
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(ans); err != nil {
		return "", err
	}
	select {
	case <-gathered:
	case <-time.After(10 * time.Second):
		log.Print("ICE gathering is slow, sending what we have")
	case <-ctx.Done():
		return "", ctx.Err()
	}
	return pc.LocalDescription().SDP, nil
}

// signal answers the offer of another tab: one JSON message {"sdp": ...}
// each way on a data channel "signal".
func (m *mesh) signal(raw io.ReadWriteCloser) {
	defer raw.Close()
	buf := make([]byte, 64*1024)
	n, err := raw.Read(buf)
	if err != nil {
		return
	}
	var req struct {
		SDP string `json:"sdp"`
	}
	if err := json.Unmarshal(buf[:n], &req); err != nil {
		log.Printf("signal: %v", err)
		return
	}
	pc, err := m.newPeer()
	if err != nil {
		log.Printf("signal: %v", err)
		return
	}
	m.add(pc, nil)
	sdp, err := answerOffer(m.ctx, pc, req.SDP)
	if err != nil {
		log.Printf("signal: %v", err)
		pc.Close()
		return
	}
	b, _ := json.Marshal(map[string]string{"sdp": sdp})
	raw.Write(b)
}

// serve forwards local TCP connections (kubelet, kube-proxy, pods) to the
// kube-apiserver in the browser, through any connected tab.
func (m *mesh) serve(ctx context.Context, l net.Listener) {
	go func() { <-ctx.Done(); l.Close() }()
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		go func() {
			raw := newAPIConn(m.openAPI)
			if raw == nil {
				c.Close()
				return
			}
			splice(c, raw)
		}()
	}
}

// openAPI opens a data channel to the kube-apiserver. A tab that was just
// closed may still count as connected for some seconds: then the channel
// does not open, and the next tab gets its turn.
func (m *mesh) openAPI() io.ReadWriteCloser {
	for _, pc := range m.connected() {
		dc, err := m.apiChannel(pc)
		if err != nil {
			continue
		}
		opened := make(chan io.ReadWriteCloser, 1)
		dc.OnOpen(func() {
			raw, err := dc.Detach()
			if err != nil {
				raw = nil
			}
			opened <- raw
		})
		select {
		case raw := <-opened:
			if raw != nil {
				return raw
			}
		case <-time.After(3 * time.Second):
			dc.Close()
		case <-m.ctx.Done():
			return nil
		}
	}
	return nil
}

// onDataChannel takes the channels a tab opens: "kubelet:<port>" from the
// kube-apiserver to the kubelet (logs, exec, port-forward), "signal", and
// "gateway" for a pod in a browser, "mirror" for a request of its image, and "pods" for the packets between the pods.
func (m *mesh) onDataChannel(dc *webrtc.DataChannel) {
	label := dc.Label()
	switch label {
	case "ctl":
		// The browser only opens "ctl" so the offer carries an SCTP section; nothing to do.
		return
	case "signal":
		dc.OnOpen(func() {
			if raw, err := dc.Detach(); err == nil {
				m.signal(raw)
			}
		})
		return
	case "gateway":
		if m.gateway == nil {
			dc.Close()
			return
		}
		dc.OnOpen(func() {
			if raw, err := dc.Detach(); err == nil {
				m.serveGateway(raw)
			}
		})
		return
	}
	if label == "mirror" && m.mirror != nil {
		dc.OnOpen(func() {
			if raw, err := dc.Detach(); err == nil {
				m.serveMirror(raw)
			}
		})
		return
	}
	if label == "pods" && m.pods != nil {
		dc.OnOpen(func() {
			if raw, err := dc.Detach(); err == nil {
				m.pods.serve(m.ctx, raw)
			}
		})
		return
	}
	target, ok := strings.CutPrefix(label, "kubelet:")
	if !ok {
		log.Printf("ignoring data channel %q", label)
		dc.Close()
		return
	}
	dc.OnOpen(func() {
		raw, err := dc.Detach()
		if err != nil {
			return
		}
		c, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", target), 10*time.Second)
		if err != nil {
			log.Printf("dial kubelet: %v", err)
			raw.Close()
			return
		}
		splice(c, raw)
	})
}

// dataChannelRW turns a detached data channel into a stream: SCTP messages are
// at most 64 KiB, writes are chunked accordingly.
type dataChannelRW struct {
	io.ReadWriteCloser
}

func (d dataChannelRW) Write(p []byte) (int, error) {
	n := 0
	for len(p) > 0 {
		chunk := min(len(p), 16*1024)
		w, err := d.ReadWriteCloser.Write(p[:chunk])
		n += w
		if err != nil {
			return n, err
		}
		p = p[chunk:]
	}
	return n, nil
}

func splice(c net.Conn, raw io.ReadWriteCloser) {
	dc := dataChannelRW{raw}
	var once sync.Once
	closeBoth := func() { c.Close(); raw.Close() }
	go func() {
		buf := make([]byte, 64*1024)
		io.CopyBuffer(c, dc, buf)
		once.Do(closeBoth)
	}()
	go func() {
		buf := make([]byte, 16*1024)
		io.CopyBuffer(dc, c, buf)
		once.Do(closeBoth)
	}()
}

// ---- node bootstrap ----

func addLoopbackIP(ip string) error {
	lo, err := netlink.LinkByName("lo")
	if err != nil {
		return err
	}
	addr, err := netlink.ParseAddr(ip + "/32")
	if err != nil {
		return err
	}
	return netlink.AddrReplace(lo, addr)
}

func writeFile(path, content string, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, []byte(content), mode)
}

const containerdSocket = "/run/containerd/containerd.sock"

func runNode(ctx context.Context, tok offerToken) error {
	prepareUnprivileged()
	if err := setupCgroups(); err != nil {
		log.Printf("cgroups: %v", err)
	}
	files := map[string]string{
		"/etc/kubernetes/pki/ca.crt":             tok.CA,
		"/etc/kubernetes/bootstrap-kubelet.conf": kubeletKubeconfig("token: " + tok.Token),
	}
	kubeletConfig := `apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
authentication:
  anonymous: {enabled: false}
  webhook: {enabled: true}
  x509: {clientCAFile: /etc/kubernetes/pki/ca.crt}
authorization: {mode: Webhook}
cgroupDriver: cgroupfs
clusterDNS: [10.96.0.10]
clusterDomain: cluster.local
containerRuntimeEndpoint: unix://` + containerdSocket + `
failSwapOn: false
rotateCertificates: true
resolvConf: /etc/resolv.conf
evictionHard:
  memory.available: "1Mi"
  nodefs.available: "1%"
  nodefs.inodesFree: "1%"
  imagefs.available: "1%"
imageGCHighThresholdPercent: 100
# flannel, kube-proxy, CoreDNS and pause are pulled on every join: in parallel.
serializeImagePulls: false
failCgroupV1: false
`
	// In a container the kubelet does not find the file system of its files. In
	// a VM it does, and there it counts ephemeral storage.
	kubeletConfig += fmt.Sprintf("localStorageCapacityIsolation: %t\n", tok.Kind == "vm")
	switch {
	case inUserNS:
		kubeletConfig += "featureGates:\n  KubeletInUserNamespace: true\n"
	case tok.Kind == "vm":
		// containerd tells the kubelet when a container ends. Else the kubelet
		// only looks once per second, and flannel has two init containers.
		kubeletConfig += "featureGates:\n  EventedPLEG: true\n"
	}
	for p, c := range files {
		if err := writeFile(p, c, 0o600); err != nil {
			return err
		}
	}
	// Now and then a registry download stops in the middle and never sends
	// another byte (seen on WSL2 with Docker Desktop, with and without
	// pasta). containerd cancels a pull without progress, and the next try
	// opens new connections and works.
	// Do that after 20 seconds instead of the default five minutes. Shorter
	// would also cancel healthy downloads that wait for a few TCP retransmits,
	// and each failed pull costs a growing kubelet back-off.
	//
	// The default pull through the transfer service counts a layer as active
	// only after it reported progress, so a download that stalls in its first
	// bytes is never cancelled. The local pull counts every HTTP request from
	// its start.
	pullTimeout, late, snapshots := "20s", "", ""
	if tok.Kind == "vm" {
		// The page does its own requests, and an image of the node image
		// waits until its layer is there.
		pullTimeout, late = "10m", lateImages
		var err error
		if snapshots, err = startSnapshotter(); err != nil {
			log.Printf("the images go into the memory of the node: %v", err)
		}
		// without a key, the volumes of the cluster are in another browser, or the page is older
		if key := os.Getenv(volumeKeyEnv); key != "" {
			_ = os.Unsetenv(volumeKeyEnv) // not for the kubelet and containerd
			if err := startVolumes(tok.Name, key); err != nil {
				log.Printf("no persistent volumes on this node: %v", err)
			}
		}
	}
	containerdConfig := "version = 4\n" + snapshots +
		"[plugins.'io.containerd.cri.v1.images']\n" +
		"  image_pull_progress_timeout = '" + pullTimeout + "'\n" +
		"  use_local_image_pull = true\n"
	if tok.Kind == "vm" {
		// The disk is memory: do not keep a layer packed and unpacked. And
		// containerd asks for the size of the files of each container and the
		// state of each layer every 10 seconds, which nobody here needs so often.
		containerdConfig += "  discard_unpacked_layers = true\n" +
			"  stats_collect_period = 60\n"
	}
	if snapshots != "" {
		containerdConfig += "  snapshotter = '" + snapshotter + "'\n" +
			"  disable_snapshot_annotations = false\n"
	}
	if mirror := startImageMirror(late); mirror != "" {
		if tok.Kind == "vm" {
			if err := writeMirrors(registryConfigDir, mirror, tok.Mirrors); err != nil {
				return err
			}
		}
		containerdConfig += "[plugins.'io.containerd.cri.v1.images'.registry]\n" +
			"  config_path = '" + registryConfigDir + "'\n"
	}
	containerdConfig += "[plugins.'io.containerd.cri.v1.runtime'.cni]\n" +
		"  conf_dir = '" + cniReadyDir + "'\n" // see cni.go
	if tok.Kind == "vm" {
		// and one program less to start for each pod: containerd can set up lo
		containerdConfig += "  bin_dirs = ['" + flannelBinDir + "', '/opt/cni/bin']\n" +
			"  use_internal_loopback = true\n"
	}
	runtime := ""
	if tok.Kind == "vm" {
		// containerd asks each container for its CPU time every second, for a
		// kubelet that looks every 10 seconds.
		runtime += "  stats_collect_period = '10s'\n"
	}
	if inUserNS {
		// No AppArmor and no lower oom_score_adj than our own in a user namespace.
		runtime += "  disable_apparmor = true\n" +
			"  restrict_oom_score_adj = true\n"
	}
	if runtime != "" {
		containerdConfig += "[plugins.'io.containerd.cri.v1.runtime']\n" + runtime
	}
	binary := ""
	switch {
	case inUserNS || seccompFiltered():
		binary = runcWrapper // see runc.go
	case tok.Kind == "vm":
		// Programs start slowly on an emulated CPU, and runc is a large one that
		// starts itself again in every container. crun is written in C and takes
		// a third of the time.
		binary = "/usr/bin/crun"
	}
	if binary != "" {
		containerdConfig += "[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runc.options]\n" +
			"  BinaryName = '" + binary + "'\n"
	}
	if err := writeFile("/etc/tabernetes/containerd.toml", containerdConfig, 0o644); err != nil {
		return err
	}
	// The kubelet reads the system UUID from /etc/machine-id.
	if _, err := os.Stat("/etc/machine-id"); err != nil {
		id := make([]byte, 16)
		if _, err := rand.Read(id); err != nil {
			return err
		}
		if err := writeFile("/etc/machine-id", hex.EncodeToString(id)+"\n", 0o444); err != nil {
			return err
		}
	}
	// The kubelet ends when it does not find containerd, but it is a large
	// program: on the CPU of a VM it takes a second until it reads its
	// configuration. So both start at once, and the configuration comes when
	// containerd is there.
	const configFile = kubeletDir + "/config.yaml"
	startKubelet, err := holdFile(configFile, kubeletConfig)
	if err != nil {
		return err
	}
	bootstrapped := func() {}
	if tok.Kind == "vm" {
		bootstrapped = bootstrapAhead(ctx, tok)
	}
	go syncCNI(ctx)
	go supervise(ctx, "containerd", "containerd", "--config=/etc/tabernetes/containerd.toml")
	kubeletArgs := []string{
		"--bootstrap-kubeconfig=/etc/kubernetes/bootstrap-kubelet.conf",
		"--kubeconfig=" + kubeletDir + "/kubeconfig",
		"--config=" + configFile,
		"--hostname-override=" + tok.Name,
		"--node-ip=" + tok.IP,
		"--v=1",
	}
	if tok.Kind != "vm" {
		// for the StorageClass local-path (k8s/tabernetes/addons/local-path-storage.yaml)
		kubeletArgs = append(kubeletArgs, "--node-labels=tabernetes.dev/node-type=docker")
	}
	go supervise(ctx, "kubelet", "kubelet", kubeletArgs...)
	if err := waitForSocket(ctx, containerdSocket, 30*time.Second); err != nil {
		return fmt.Errorf("containerd did not start, see /var/log/containerd.log: %w", err)
	}
	if tok.Kind == "vm" {
		pullAhead(ctx)
	}
	bootstrapped()
	return startKubelet()
}

// holdFile makes a pipe of a file: who reads it waits until release writes the
// content. After that it is a file like any other.
func holdFile(path, content string) (release func() error, err error) {
	if err := errors.Join(os.MkdirAll(filepath.Dir(path), 0o755), os.RemoveAll(path), syscall.Mkfifo(path, 0o600)); err != nil {
		return nil, err
	}
	pipe, err := os.OpenFile(path, os.O_RDWR, 0) // only for writing, it would wait for a reader
	if err != nil {
		return nil, err
	}
	return func() error {
		_, err := pipe.WriteString(content)
		return errors.Join(replaceFile(path, []byte(content)), err, pipe.Close())
	}, nil
}

func waitForSocket(ctx context.Context, path string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		c, err := net.Dial("unix", path)
		if err == nil {
			c.Close()
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("no socket at %s after %s: %w", path, timeout, err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}

// supervise runs a process, prefixes its output and restarts it when it dies.
func supervise(ctx context.Context, name, bin string, args ...string) {
	if p, err := exec.LookPath(bin); err == nil {
		bin = p
	}
	for ctx.Err() == nil {
		cmd := exec.CommandContext(ctx, bin, args...)
		out, _ := cmd.StdoutPipe()
		cmd.Stderr = cmd.Stdout
		if err := startOwn(cmd); err != nil {
			log.Printf("%s: %v", name, err)
			time.Sleep(2 * time.Second)
			continue
		}
		logFile, _ := os.OpenFile("/var/log/"+name+".log", os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		sc := bufio.NewScanner(out)
		sc.Buffer(make([]byte, 64*1024), 1024*1024)
		for sc.Scan() {
			line := sc.Text()
			if logFile != nil {
				fmt.Fprintln(logFile, line)
			}
			if os.Getenv("TABERNETES_VERBOSE") != "" || (strings.HasPrefix(line, "E") || strings.HasPrefix(line, "F")) && !isNoise(line) {
				log.Printf("%s: %s", name, line)
			}
		}
		if err := sc.Err(); err != nil {
			// a line over 1 MiB: read on, else the process blocks on a full pipe
			log.Printf("%s: %v, no more of its output until it restarts", name, err)
			_, _ = io.Copy(io.Discard, out)
		}
		err := waitOwn(cmd)
		if logFile != nil {
			logFile.Close()
		}
		if ctx.Err() != nil {
			return
		}
		log.Printf("%s exited (%v), restarting", name, err)
		time.Sleep(2 * time.Second)
	}
}

// noise are kubelet errors that are expected in a container or during the
// first seconds of a node. They stay in /var/log/kubelet.log.
var noise = []string{
	"cannot find filesystem info for device", // cadvisor cannot map the container's overlay to a disk
	"HasDedicatedImageFs",                    // same, from the eviction manager
	"checkpoint is not found",                // first start
	"PLEG is not healthy: pleg has yet to be successful",
	"not found\" node=", // node not registered yet
	"Error getting the current node from lister",
	"Error updating node status, will retry",
	"Failed to get node when trying to set owner ref to the node lease",
	"Stopped receiving OOM notifications", // /dev/kmsg is /dev/null without --privileged
	// Every 5 minutes: in the user namespace the kubelet may not read
	// /proc/1/ns/pid of the agent, so it skips its own OOM score.
	"failed to find pid namespace of init process",
	// The kubelet sends events before its client certificate exists.
	`User \"system:anonymous\" cannot create resource \"events\"`,
}

func isNoise(line string) bool {
	for _, n := range noise {
		if strings.Contains(line, n) {
			return true
		}
	}
	return false
}

// prepareUnprivileged makes a container without --privileged usable for
// containerd and the kubelet. Docker mounts the cgroup tree and /proc/sys
// read-only and hides /dev/kmsg there. With --privileged it does nothing.
func prepareUnprivileged() {
	for _, p := range []string{"/sys/fs/cgroup", "/proc/sys"} {
		if err := remountRW(p); err != nil {
			log.Printf("remount %s read-write: %v", p, err)
		}
	}
	// The kubelet's OOM watcher needs to open /dev/kmsg.
	if _, err := os.Lstat("/dev/kmsg"); errors.Is(err, os.ErrNotExist) {
		if err := os.Symlink(kmsgTarget, "/dev/kmsg"); err != nil {
			log.Printf("/dev/kmsg: %v", err)
		}
	}
}

const kmsgTarget = "/dev/null"

// seccompFiltered reports whether this process runs under a seccomp filter,
// as it does in a Docker container without --privileged.
func seccompFiltered() bool {
	status, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return false
	}
	for line := range strings.Lines(string(status)) {
		if v, ok := strings.CutPrefix(line, "Seccomp:"); ok {
			return strings.TrimSpace(v) == "2"
		}
	}
	return false
}

func readOnly(path string) (bool, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return false, err
	}
	const stRdonly = 0x1
	return st.Flags&stRdonly != 0, nil
}

func remountRW(path string) error {
	ro, err := readOnly(path)
	if err != nil || !ro {
		return err
	}
	const keep = syscall.MS_NOSUID | syscall.MS_NODEV | syscall.MS_NOEXEC
	// /proc/sys is a read-only bind mount, /sys/fs/cgroup a read-only mount.
	for _, flags := range []uintptr{syscall.MS_REMOUNT | syscall.MS_BIND | keep, syscall.MS_REMOUNT | keep} {
		if err := syscall.Mount("", path, "", flags, ""); err != nil {
			return err
		}
		if ro, err = readOnly(path); err != nil || !ro {
			return err
		}
	}
	return errors.New("still read-only")
}

// setupCgroups moves all processes into a child cgroup so that the kubelet
// can enable controllers on the container's cgroup v2 root ("no internal
// processes" rule).
func setupCgroups() error {
	const root = "/sys/fs/cgroup"
	if _, err := os.Stat(root + "/cgroup.controllers"); err != nil {
		return errors.New("cgroup v2 not available")
	}
	if err := os.MkdirAll(root+"/init", 0o755); err != nil {
		return err
	}
	procs, err := os.ReadFile(root + "/cgroup.procs")
	if err != nil {
		return err
	}
	for _, pid := range strings.Fields(string(procs)) {
		_ = os.WriteFile(root+"/init/cgroup.procs", []byte(pid), 0o644)
	}
	ctrls, err := os.ReadFile(root + "/cgroup.controllers")
	if err != nil {
		return err
	}
	var enable []string
	for _, c := range strings.Fields(string(ctrls)) {
		enable = append(enable, "+"+c)
	}
	return os.WriteFile(root+"/cgroup.subtree_control", []byte(strings.Join(enable, " ")), 0o644)
}
