package main

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/gob"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"strings"
	"syscall/js"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/component-base/version"

	"k8s.io/kubernetes/cmd/tabernetes/etcdshim"
	podutil "k8s.io/kubernetes/pkg/api/v1/pod"
	deploymentutil "k8s.io/kubernetes/pkg/controller/deployment/util"
)

// The cluster survives a reload: the page keeps it in the IndexedDB of the
// browser (web/src/state.ts, globalThis.tabernetesState). It is what a
// control plane node keeps on its disk: the files of the PKI, the tokens and
// kubeconfigs in dataDir, and the data of etcd (a snapshot, etcdshim).
//
// The nodes do not survive: the tabs and the docker nodes of the last visit
// are gone. The control plane removes them with their pods before the
// controllers start, so that Deployments and DaemonSets start their pods on
// the nodes of this visit.

// savedState is what the page keeps.
type savedState struct {
	// Version of Kubernetes that wrote it. Another minor version starts
	// a new cluster.
	Version string
	Files   map[string][]byte // name in dataDir -> content
	Etcd    []byte
	// Addons names the addons it got (addonsHash). A build with other
	// addons applies them again.
	Addons string
}

// stateAPI is globalThis.tabernetesState: load(): Promise<Uint8Array|null>
// and save(data: Uint8Array): Promise. Undefined where nothing is kept.
func stateAPI() js.Value {
	if v := js.Global().Get("tabernetesState"); v.Type() == js.TypeObject {
		return v
	}
	return js.Undefined()
}

func minor(v string) string {
	parts := strings.SplitN(strings.TrimPrefix(v, "v"), ".", 3)
	if len(parts) < 2 {
		return v
	}
	return parts[0] + "." + parts[1]
}

// loadState returns the cluster of the last visit, or nil.
func loadState() *savedState {
	api := stateAPI()
	if api.IsUndefined() {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	v, err := awaitPromise(ctx, api.Call("load"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "tabernetes: loading the saved cluster:", err)
		return nil
	}
	if v.IsNull() || v.IsUndefined() || v.Length() == 0 {
		return nil
	}
	b := make([]byte, v.Length())
	js.CopyBytesToGo(b, v)
	var st savedState
	if err := gob.NewDecoder(bytes.NewReader(b)).Decode(&st); err != nil {
		fmt.Fprintln(os.Stderr, "tabernetes: the saved cluster:", err)
		status("the saved cluster is broken, starting a new one")
		return nil
	}
	if minor(st.Version) != minor(version.Get().GitVersion) {
		status(fmt.Sprintf("the saved cluster is from Kubernetes %s, starting a new one", st.Version))
		return nil
	}
	err = etcdshim.Check(st.Etcd)
	if st.Files["ca.crt"] == nil || st.Files["tokens.csv"] == nil || st.Files["admin.kubeconfig"] == nil {
		err = errors.New("files are missing")
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "tabernetes: the saved cluster:", err)
		status("the saved cluster is broken, starting a new one")
		return nil
	}
	if st.Addons != addonsHash() { // from another build
		if etcd, err := etcdshim.Map(st.Etcd, currentAffinity); err == nil {
			st.Etcd = etcd
		}
		// The address of the kube-apiserver up to v2.2.0: it would stay an endpoint
		// of the Service kubernetes until its lease ends.
		if etcd, err := etcdshim.Without(st.Etcd, "/registry/masterleases/10.0.0.1"); err == nil {
			st.Etcd = etcd
		}
	}
	return &st
}

// restoreFiles writes the files of a saved cluster back to dataDir and
// returns the cluster.
func (st *savedState) restoreFiles() (*cluster, error) {
	for name, b := range st.Files {
		if err := os.WriteFile(p(name), b, 0o600); err != nil {
			return nil, err
		}
	}
	ca, err := loadPKI(p("ca.crt"), p("ca.key"))
	if err != nil {
		return nil, err
	}
	if !servesAdvertiseIP(st.Files["apiserver.crt"]) { // from another build
		ca.issueAPIServer()
	}
	// the first line of tokens.csv is the admin (boot)
	admin, _, _ := strings.Cut(string(st.Files["tokens.csv"]), ",")
	return &cluster{ca: ca, adminToken: admin}, nil
}

// servesAdvertiseIP tells whether a saved certificate of the kube-apiserver
// is valid for the address that joined nodes use.
func servesAdvertiseIP(b []byte) bool {
	block, _ := pem.Decode(b)
	if block == nil {
		return false
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	return err == nil && cert.VerifyHostname(advertiseIP) == nil
}

// stateFiles reads the files of dataDir that a restore needs.
func stateFiles() map[string][]byte {
	files := map[string][]byte{}
	entries, err := os.ReadDir(dataDir)
	must(err)
	for _, e := range entries {
		if !e.Type().IsRegular() {
			continue
		}
		b, err := os.ReadFile(p(e.Name()))
		must(err)
		files[e.Name()] = b
	}
	return files
}

// flushState saves the last changes of the cluster now (etcdshim.Server.Flush).
var flushState = func() {}

// stateSaver returns the function that etcdshim calls with a snapshot, or
// nil where nothing is kept.
func stateSaver(files map[string][]byte) func([]byte) {
	api := stateAPI()
	if api.IsUndefined() {
		return nil
	}
	ver, addons := version.Get().GitVersion, addonsHash()
	return func(etcd []byte) {
		var buf bytes.Buffer
		if err := gob.NewEncoder(&buf).Encode(savedState{Version: ver, Files: files, Etcd: etcd, Addons: addons}); err != nil {
			fmt.Fprintln(os.Stderr, "tabernetes: saving the cluster:", err)
			return
		}
		a := js.Global().Get("Uint8Array").New(buf.Len())
		js.CopyBytesToJS(a, buf.Bytes())
		api.Call("save", a)
	}
}

// dropOldNodes removes the nodes of the last visit, and their pods.
func dropOldNodes(ctx context.Context) error {
	cs, err := adminClient()
	if err != nil {
		return err
	}
	nodes, err := cs.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return err
	}
	for _, n := range nodes.Items {
		dropNode(n.Name)
	}
	// The cluster is worth more than its status: a webhook of the visitor may refuse the change,
	// or its pod is gone and nothing answers.
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err := staleDeployments(ctx, cs); err != nil {
		fmt.Fprintln(os.Stderr, "tabernetes: the status of the Deployments:", err)
	}
	return nil
}

// staleDeployments takes the pods that went with their nodes out of the status of
// their ReplicaSets and Deployments, as the controllers do. They start only
// after the cluster is ready, and until then `kubectl wait --for=condition=Available`
// would see the status of the last visit and return before a pod runs.
func staleDeployments(ctx context.Context, cs kubernetes.Interface) error {
	pods, err := cs.CoreV1().Pods("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return err
	}
	ready := map[types.UID]int32{} // of a ReplicaSet or a Deployment
	for _, pod := range pods.Items {
		if o := metav1.GetControllerOf(&pod); o != nil && podutil.IsPodReady(&pod) {
			ready[o.UID]++
		}
	}
	sets, err := cs.AppsV1().ReplicaSets("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return err
	}
	for _, rs := range sets.Items {
		n := ready[rs.UID]
		if o := metav1.GetControllerOf(&rs); o != nil {
			ready[o.UID] += n
		}
		if rs.Status.ReadyReplicas <= n {
			continue
		}
		rs.Status.ReadyReplicas, rs.Status.AvailableReplicas = n, min(rs.Status.AvailableReplicas, n)
		if _, err := cs.AppsV1().ReplicaSets(rs.Namespace).UpdateStatus(ctx, &rs, metav1.UpdateOptions{}); err != nil {
			return err
		}
	}
	deployments, err := cs.AppsV1().Deployments("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return err
	}
	for _, d := range deployments.Items {
		n, s := ready[d.UID], &d.Status
		if s.ReadyReplicas <= n {
			continue
		}
		s.ReadyReplicas, s.AvailableReplicas = n, min(s.AvailableReplicas, n)
		s.UnavailableReplicas = max(s.Replicas-s.AvailableReplicas, 0)
		if s.AvailableReplicas < *d.Spec.Replicas-deploymentutil.MaxUnavailable(d) {
			// the reason and the message of the deployment controller
			deploymentutil.SetDeploymentCondition(s, *deploymentutil.NewDeploymentCondition(appsv1.DeploymentAvailable, corev1.ConditionFalse,
				deploymentutil.MinimumReplicasUnavailable, "Deployment does not have minimum availability."))
		}
		if _, err := cs.AppsV1().Deployments(d.Namespace).UpdateStatus(ctx, &d, metav1.UpdateOptions{}); err != nil {
			return err
		}
	}
	return nil
}
