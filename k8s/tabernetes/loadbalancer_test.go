package main

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestLoadBalancerAddress(t *testing.T) {
	lb := func(name, wants, has string) *corev1.Service {
		s := &corev1.Service{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: name}, Spec: corev1.ServiceSpec{Type: corev1.ServiceTypeLoadBalancer, LoadBalancerIP: wants}}
		if has != "" {
			s.Status.LoadBalancer = *lbStatus(has)
		}
		return s
	}
	old, second := lb("old", "", "10.0.2.2"), lb("second", "", "")
	all := []*corev1.Service{old, second}
	l := &loadBalancers{ips: map[string]string{}}
	for _, tc := range []struct {
		svc  *corev1.Service
		want string // "" for an error
	}{
		{old, "10.0.2.2"}, // of an earlier visit
		{lb("first", "", ""), "10.0.2.1"},
		{second, "10.0.2.3"},
		{lb("first", "", ""), "10.0.2.1"}, // keeps it before its status is there
		{lb("asks", "10.0.2.77", ""), "10.0.2.77"},
		{lb("asks-too", "10.0.2.77", ""), ""},
		{lb("cloud", "203.0.113.7", ""), "10.0.2.4"},
		{lb("copied", "", "10.0.2.1"), "10.0.2.5"}, // the status of another Service
	} {
		ip, err := l.address(tc.svc, all)
		if ip != tc.want || (err != nil) != (tc.want == "") {
			t.Errorf("%s: %q, %v; want %q", tc.svc.Name, ip, err, tc.want)
		}
		if err == nil {
			l.ips[lbKey(tc.svc)] = ip
		}
	}
	for i := 6; i < 255; i++ {
		if i != 77 {
			l.ips[itoa(i)] = "10.0.2." + itoa(i)
		}
	}
	if ip, err := l.address(lb("last", "", ""), all); err == nil {
		t.Errorf("got %s without a free address", ip)
	}
}
