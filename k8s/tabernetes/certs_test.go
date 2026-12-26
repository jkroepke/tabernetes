package main

import (
	"crypto/x509"
	"encoding/pem"
	"slices"
	"strings"
	"testing"
	"time"

	certificatesv1 "k8s.io/api/certificates/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/utils/ptr"
)

func TestBundleFile(t *testing.T) {
	ca := func(s string) string {
		return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte(s)}))
	}
	bundle := func(name, signer, tier string, cas ...string) *certificatesv1.ClusterTrustBundle {
		return &certificatesv1.ClusterTrustBundle{
			ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{"tier": tier}},
			Spec:       certificatesv1.ClusterTrustBundleSpec{SignerName: signer, TrustBundle: "a comment\n" + strings.Join(cas, "\n")},
		}
	}
	tp := &tabPod{n: &tabNode{cs: fake.NewClientset(bundle("one", "", "", ca("b"), ca("a"), ca("b")), bundle("s:x", "s", "new", ca("x")), bundle("s:y", "s", "old", ca("y"), ca("x")))}}
	labels := func(m map[string]string) *metav1.LabelSelector { return &metav1.LabelSelector{MatchLabels: m} }
	for _, tt := range []struct {
		name string
		p    corev1.ClusterTrustBundleProjection
		want string
		err  string
	}{
		{"by name", corev1.ClusterTrustBundleProjection{Name: ptr.To("one")}, ca("a") + ca("b"), ""},
		{"none of the name", corev1.ClusterTrustBundleProjection{Name: ptr.To("two")}, "", `while getting ClusterTrustBundle: clustertrustbundles.certificates.k8s.io "two" not found`},
		{"optional", corev1.ClusterTrustBundleProjection{Name: ptr.To("two"), Optional: ptr.To(true)}, "", ""},
		{"all of a signer", corev1.ClusterTrustBundleProjection{SignerName: ptr.To("s"), LabelSelector: labels(nil)}, ca("x") + ca("y"), ""},
		{"some of a signer", corev1.ClusterTrustBundleProjection{SignerName: ptr.To("s"), LabelSelector: labels(map[string]string{"tier": "new"})}, ca("x"), ""},
		{"no selector", corev1.ClusterTrustBundleProjection{SignerName: ptr.To("s")}, "", "combination of signerName and labelSelector matched zero ClusterTrustBundles"},
		{"optional without a selector", corev1.ClusterTrustBundleProjection{SignerName: ptr.To("s"), Optional: ptr.To(true)}, "", ""},
	} {
		tt.p.Path = "ca.pem"
		files, err := tp.bundleFile(t.Context(), &tt.p, fileAttr{mode: 0o644})
		if msg := ""; err != nil {
			if msg = err.Error(); msg != tt.err {
				t.Errorf("%s: %v", tt.name, err)
			}
			continue
		}
		if tt.err != "" || len(files) != 1 || files[0].path != "ca.pem" || string(files[0].data) != tt.want {
			t.Errorf("%s: %q, want %q, %s", tt.name, files[0].data, tt.want, tt.err)
		}
	}
}

// A signer in the cluster makes the certificate of a pod.
func TestCertFiles(t *testing.T) {
	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default", UID: "1"}}
	p := &corev1.PodCertificateProjection{SignerName: "example.com/s", KeyType: "ECDSAP256", CredentialBundlePath: "all.pem", KeyPath: "key.pem", CertificateChainPath: "certs/chain.pem"}
	pod.Spec = corev1.PodSpec{
		ServiceAccountName: "default",
		Containers:         []corev1.Container{{Name: "web", Image: "slow"}},
		Volumes: []corev1.Volume{{Name: "certs", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{
			Sources: []corev1.VolumeProjection{{PodCertificate: p}},
		}}}},
	}
	n, _ := fakeNode(t, pod)
	n.stop = make(chan struct{})
	defer close(n.stop)
	for _, err := range []error{
		n.cs.(*fake.Clientset).Tracker().Add(&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: n.name, UID: "n"}}),
		n.cs.(*fake.Clientset).Tracker().Add(&corev1.ServiceAccount{ObjectMeta: metav1.ObjectMeta{Name: "default", Namespace: "default", UID: "s"}}),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	tp := n.newPod(pod)
	n.pods[types.UID("1")] = tp
	api := n.cs.CertificatesV1().PodCertificateRequests("default")
	chain := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("web")}))
	go func() {
		for {
			l, err := api.List(t.Context(), metav1.ListOptions{})
			if err != nil {
				return
			}
			for _, r := range l.Items {
				now := metav1.Now()
				r.Status = certificatesv1.PodCertificateRequestStatus{
					CertificateChain: chain, NotBefore: &now, NotAfter: ptr.To(metav1.NewTime(now.Add(time.Hour))), BeginRefreshAt: ptr.To(metav1.NewTime(now.Add(30 * time.Minute))),
					Conditions: []metav1.Condition{{Type: certificatesv1.PodCertificateRequestConditionTypeIssued, Status: metav1.ConditionTrue}},
				}
				if r.Spec.PodName == "web" && r.Spec.NodeUID == "n" && r.Spec.ServiceAccountUID == "s" {
					_, _ = api.UpdateStatus(t.Context(), &r, metav1.UpdateOptions{})
				}
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
	files, err := tp.certFiles(t.Context(), "certs", 0, p, fileAttr{mode: 0o644})
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	for _, f := range files {
		paths = append(paths, f.path)
	}
	if want := []string{"all.pem", "key.pem", "certs/chain.pem"}; !slices.Equal(paths, want) {
		t.Fatalf("files %q, want %q", paths, want)
	}
	key, _ := pem.Decode(files[1].data)
	if key == nil {
		t.Fatalf("key %q", files[1].data)
	}
	if _, err := x509.ParsePKCS8PrivateKey(key.Bytes); err != nil {
		t.Error(err)
	}
	if string(files[2].data) != chain || string(files[0].data) != string(files[1].data)+chain {
		t.Errorf("%q %q", files[0].data, files[2].data)
	}
}
