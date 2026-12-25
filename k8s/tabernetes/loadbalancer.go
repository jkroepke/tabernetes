package main

import (
	"context"
	"fmt"
	"net/netip"
	"sync"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/labels"
	utilfeature "k8s.io/apiserver/pkg/util/feature"
	"k8s.io/client-go/informers"
	"k8s.io/client-go/kubernetes"
	corelisters "k8s.io/client-go/listers/core/v1"
	"k8s.io/client-go/tools/clientcmd"
	cloudprovider "k8s.io/cloud-provider"
	"k8s.io/cloud-provider/controllers/service"
	controllersmetrics "k8s.io/component-base/metrics/prometheus/controllers"
)

// Services of the type LoadBalancer. The page is the cloud: the service
// controller of the upstream cloud-controller-manager runs here with a cloud
// that has nothing but load balancers, and those are only an address of
// lbCIDR. What reaches the address goes to a ready endpoint of the Service:
//
//   - from a pod and from the terminal through route (clusternet.go);
//   - from the browser through proxy <ip> (web/src/proxy.js). The status line
//     under the terminal links the ports (forwards.go);
//   - from a pod on a joined node through its kube-proxy, which knows the
//     address from the status of the Service.
//
// A Service with a loadBalancerClass is for somebody else, as in every
// cluster.
type loadBalancers struct {
	services corelisters.ServiceLister

	mu   sync.Mutex
	ips  map[string]string // the address of each Service, by namespace/name
	gone map[string]func() // takes its links away
}

// runServiceController gives the Services of the type LoadBalancer their
// addresses.
func runServiceController(ctx context.Context) error {
	cfg, err := clientcmd.BuildConfigFromFlags("", p("admin.kubeconfig"))
	if err != nil {
		return err
	}
	cfg.UserAgent = "tabernetes/service-controller"
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return err
	}
	f := informers.NewSharedInformerFactory(cs, 0)
	lbs := &loadBalancers{services: f.Core().V1().Services().Lister(), ips: map[string]string{}, gone: map[string]func(){}}
	c, err := service.New(lbs, cs, f.Core().V1().Services(), f.Core().V1().Nodes(), "tabernetes", utilfeature.DefaultFeatureGate)
	if err != nil {
		return err
	}
	f.Start(ctx.Done())
	c.Run(ctx, 1, controllersmetrics.NewControllerManagerMetrics("tabernetes"))
	return nil
}

func lbKey(svc *corev1.Service) string { return svc.Namespace + "/" + svc.Name }

func (l *loadBalancers) GetLoadBalancerName(_ context.Context, _ string, svc *corev1.Service) string {
	return cloudprovider.DefaultLoadBalancerName(svc)
}

func (l *loadBalancers) GetLoadBalancer(_ context.Context, _ string, svc *corev1.Service) (*corev1.LoadBalancerStatus, bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if ip := l.ips[lbKey(svc)]; ip != "" {
		return lbStatus(ip), true, nil
	}
	// a Service of an earlier visit
	return &svc.Status.LoadBalancer, len(svc.Status.LoadBalancer.Ingress) > 0, nil
}

func (l *loadBalancers) EnsureLoadBalancer(_ context.Context, _ string, svc *corev1.Service, _ []*corev1.Node) (*corev1.LoadBalancerStatus, error) {
	all, err := l.services.List(labels.Everything())
	if err != nil {
		return nil, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	ip, err := l.address(svc, all)
	if err != nil {
		return nil, err
	}
	key := lbKey(svc)
	l.ips[key] = ip
	if gone := l.gone[key]; gone != nil {
		gone()
	}
	l.gone[key] = addLinks(svc, ip)
	return lbStatus(ip), nil
}

// UpdateLoadBalancer is told about new nodes. The address does not go to nodes.
func (l *loadBalancers) UpdateLoadBalancer(context.Context, string, *corev1.Service, []*corev1.Node) error {
	return nil
}

func (l *loadBalancers) EnsureLoadBalancerDeleted(_ context.Context, _ string, svc *corev1.Service) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	key := lbKey(svc)
	if gone := l.gone[key]; gone != nil {
		gone()
	}
	delete(l.gone, key)
	delete(l.ips, key)
	return nil
}

// address returns the address of svc: the one it has, the one it asks for
// (spec.loadBalancerIP) or the first free one. all are the Services of the
// cluster: their status has the addresses of an earlier visit.
func (l *loadBalancers) address(svc *corev1.Service, all []*corev1.Service) (string, error) {
	taken := map[string]string{}
	for _, s := range all {
		if s.Spec.Type != corev1.ServiceTypeLoadBalancer {
			continue
		}
		for _, in := range s.Status.LoadBalancer.Ingress {
			taken[in.IP] = lbKey(s)
		}
	}
	for key, ip := range l.ips {
		taken[ip] = key
	}
	me := lbKey(svc)
	free := func(ip string) bool { return taken[ip] == "" || taken[ip] == me }
	// An address outside of lbCIDR is one of another cloud. A cloud without
	// support for the field ignores it.
	if ip := svc.Spec.LoadBalancerIP; inNet(ip, lbCIDR) {
		if !free(ip) {
			return "", fmt.Errorf("the address %s belongs to the Service %s", ip, taken[ip])
		}
		return ip, nil
	}
	if ip := l.ips[me]; ip != "" {
		return ip, nil
	}
	for _, in := range svc.Status.LoadBalancer.Ingress {
		if inNet(in.IP, lbCIDR) && free(in.IP) {
			return in.IP, nil
		}
	}
	n := netip.MustParsePrefix(lbCIDR)
	for ip := n.Addr().Next(); n.Contains(ip.Next()); ip = ip.Next() {
		if free(ip.String()) {
			return ip.String(), nil
		}
	}
	return "", fmt.Errorf("no address is left in %s", lbCIDR)
}

func lbStatus(ip string) *corev1.LoadBalancerStatus {
	mode := corev1.LoadBalancerIPModeVIP
	return &corev1.LoadBalancerStatus{Ingress: []corev1.LoadBalancerIngress{{IP: ip, IPMode: &mode}}}
}

// The rest of a cloud provider: nodes, zones and routes are not from here.

func (l *loadBalancers) Initialize(cloudprovider.ControllerClientBuilder, <-chan struct{}) {}
func (l *loadBalancers) LoadBalancer() (cloudprovider.LoadBalancer, bool)                  { return l, true }
func (l *loadBalancers) Instances() (cloudprovider.Instances, bool)                        { return nil, false }
func (l *loadBalancers) InstancesV2() (cloudprovider.InstancesV2, bool)                    { return nil, false }
func (l *loadBalancers) Zones() (cloudprovider.Zones, bool)                                { return nil, false }
func (l *loadBalancers) Clusters() (cloudprovider.Clusters, bool)                          { return nil, false }
func (l *loadBalancers) Routes() (cloudprovider.Routes, bool)                              { return nil, false }
func (l *loadBalancers) ProviderName() string                                              { return "tabernetes" }
func (l *loadBalancers) HasClusterID() bool                                                { return true }
