package main

import (
	"bytes"
	"context"
	"encoding/pem"
	"errors"
	"fmt"
	"path"
	"slices"
	"time"

	certificatesv1 "k8s.io/api/certificates/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/informers"
	"k8s.io/klog/v2"
	"k8s.io/kubernetes/pkg/kubelet/podcertificate"
	"k8s.io/utils/clock"
	"k8s.io/utils/ptr"
)

// Certificates in a projected volume: the CAs of a signer (clusterTrustBundle),
// and a key and a certificate of the pod itself, which a signer makes
// (podCertificate).

// certsRefresh is how often a pod looks for new ones, like the kubelet.
const certsRefresh = time.Minute

// hasCerts tells whether a volume of the pod has certificates.
func (tp *tabPod) hasCerts() bool {
	return slices.ContainsFunc(tp.pod.Spec.Volumes, func(v corev1.Volume) bool {
		return v.Projected != nil && slices.ContainsFunc(v.Projected.Sources, func(s corev1.VolumeProjection) bool {
			return s.ClusterTrustBundle != nil || s.PodCertificate != nil
		})
	})
}

// bundleFile has the CAs of the bundles that p selects, each once
// (pkg/kubelet/clustertrustbundle).
func (tp *tabPod) bundleFile(ctx context.Context, p *corev1.ClusterTrustBundleProjection, mode int32) ([]vmFile, error) {
	var bundles []certificatesv1.ClusterTrustBundle
	api := tp.n.cs.CertificatesV1().ClusterTrustBundles()
	switch {
	case p.Name != nil:
		b, err := api.Get(ctx, *p.Name, metav1.GetOptions{})
		if err == nil {
			bundles = append(bundles, *b)
		} else if !apierrors.IsNotFound(err) || !ptr.Deref(p.Optional, false) {
			return nil, fmt.Errorf("while getting ClusterTrustBundle: %w", err)
		}
	case p.SignerName != nil:
		if p.LabelSelector != nil { // without one, no bundle matches
			sel, err := metav1.LabelSelectorAsSelector(p.LabelSelector)
			if err != nil {
				return nil, fmt.Errorf("while parsing label selector: %w", err)
			}
			l, err := api.List(ctx, metav1.ListOptions{LabelSelector: sel.String()})
			if err != nil {
				return nil, fmt.Errorf("while listing ClusterTrustBundles matching label selector %v: %w", p.LabelSelector, err)
			}
			bundles = slices.DeleteFunc(l.Items, func(b certificatesv1.ClusterTrustBundle) bool { return b.Spec.SignerName != *p.SignerName })
		}
		if len(bundles) == 0 && !ptr.Deref(p.Optional, false) {
			return nil, errors.New("combination of signerName and labelSelector matched zero ClusterTrustBundles")
		}
	default:
		return nil, errors.New("ClusterTrustBundle projection requires either name or signerName to be set")
	}
	var cas [][]byte
	for _, b := range bundles {
		for ca, rest := pem.Decode([]byte(b.Spec.TrustBundle)); ca != nil; ca, rest = pem.Decode(rest) {
			cas = append(cas, ca.Bytes)
		}
	}
	slices.SortFunc(cas, bytes.Compare)
	data := []byte{}
	for _, ca := range slices.CompactFunc(cas, bytes.Equal) {
		data = append(data, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca})...)
	}
	return []vmFile{{path: path.Clean(p.Path), mode: mode, data: data}}, nil
}

// certFiles are the key and the certificate of source i of volume.
func (tp *tabPod) certFiles(ctx context.Context, volume string, i int, p *corev1.PodCertificateProjection, mode int32) ([]vmFile, error) {
	m := tp.n.podCerts()
	m.TrackPod(ctx, tp.pod)
	var key, chain []byte
	var err error
	// most signers answer at once, and no answer is a FailedMount event
	for range 40 {
		if key, chain, err = m.GetPodCertificateCredentialBundle(ctx, tp.namespace, tp.name, string(tp.uid), volume, i); err == nil || !tp.sleep(50*time.Millisecond) {
			break
		}
	}
	if err != nil {
		return nil, err
	}
	var files []vmFile
	for _, f := range []vmFile{
		{path: p.CredentialBundlePath, data: slices.Concat(key, chain)},
		{path: p.KeyPath, data: key},
		{path: p.CertificateChainPath, data: chain},
	} {
		if f.path != "" {
			files = append(files, vmFile{path: path.Clean(f.path), mode: mode, data: f.data})
		}
	}
	return files, nil
}

// podCerts is the part of the kubelet that asks for the certificates of
// the pods and renews them. It starts with the first pod that needs one.
func (n *tabNode) podCerts() *podcertificate.IssuingManager {
	n.certsOnce.Do(func() {
		only := func(field string) informers.SharedInformerFactory {
			return informers.NewSharedInformerFactoryWithOptions(n.cs, 0, informers.WithTweakListOptions(func(o *metav1.ListOptions) {
				o.FieldSelector = fields.OneTermEqualSelector(field, n.name).String()
			}))
		}
		requests, node := only("spec.nodeName"), only("metadata.name")
		n.certs = podcertificate.NewIssuingManager(klog.Background(), n.cs, nodePods{n}, n.rec,
			requests.Certificates().V1().PodCertificateRequests(), node.Core().V1().Nodes(), types.NodeName(n.name), clock.RealClock{})
		requests.Start(n.stop)
		node.Start(n.stop)
		ctx, cancel := context.WithCancel(context.Background())
		go func() {
			<-n.stop
			cancel()
		}()
		go n.certs.Run(ctx)
	})
	return n.certs
}

// nodePods are the pods of a tab node for podCerts.
type nodePods struct{ n *tabNode }

func (p nodePods) GetPodByUID(uid types.UID) (*corev1.Pod, bool) {
	p.n.mu.Lock()
	defer p.n.mu.Unlock()
	if tp := p.n.pods[uid]; tp != nil {
		return tp.pod, true
	}
	return nil, false
}

func (p nodePods) GetPods() []*corev1.Pod {
	p.n.mu.Lock()
	defer p.n.mu.Unlock()
	var out []*corev1.Pod
	for _, tp := range p.n.pods {
		out = append(out, tp.pod)
	}
	return out
}
