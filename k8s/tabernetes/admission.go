package main

import (
	"context"
	"slices"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/component-helpers/scheduling/corev1/nodeaffinity"
	v1helper "k8s.io/kubernetes/pkg/apis/core/v1/helper"
	"k8s.io/kubernetes/pkg/kubelet/lifecycle"
	schedulerframework "k8s.io/kubernetes/pkg/scheduler/framework"
	"k8s.io/kubernetes/pkg/scheduler/framework/plugins/helper"
	affinityplugin "k8s.io/kubernetes/pkg/scheduler/framework/plugins/nodeaffinity"
	"k8s.io/kubernetes/pkg/scheduler/framework/plugins/nodeports"
)

// admit checks what the scheduler checks too, because a pod with a nodeName
// does not go through it: whether the tab has room for the pod, whether its
// host ports are free and whether it wants a node with these labels and this
// OS. It returns the reason and the message of the kubelet
// (pkg/kubelet/lifecycle/predicate.go) for a pod that cannot run here, else "".
// n.mu is held.
func (n *tabNode) admit(pod *corev1.Pod) (reason, message string) {
	if pod.Spec.OS != nil && pod.Spec.OS.Name != corev1.Linux {
		return lifecycle.PodOSNotSupported, "Failed to admit pod as the OS field doesn't match node OS"
	}
	var others []*corev1.Pod
	for _, tp := range n.pods {
		tp.mu.Lock()
		if !tp.ended() {
			others = append(others, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{UID: tp.uid}, Spec: *tp.spec})
		}
		tp.mu.Unlock()
	}
	node, info := n.node(), schedulerframework.NewNodeInfo(others...)
	info.SetNode(node)
	if !nodeports.Fits(pod, info) {
		return predicateFailed(nodeports.Name, nodeports.ErrReason)
	}
	want := nodeaffinity.GetRequiredNodeAffinity(pod)
	if ok, _ := want.Match(node); !ok {
		// someone may have labelled the node
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if now, err := n.cs.CoreV1().Nodes().Get(ctx, n.name, metav1.GetOptions{}); err == nil {
			ok, _ = want.Match(now)
		}
		if !ok {
			return predicateFailed(affinityplugin.Name, affinityplugin.ErrReasonPod)
		}
	}
	short := helper.Fits(pod, info, nil, helper.ResourceRequestsOptions{EnablePodLevelResources: true})
	// resources that the node does not know are the business of someone else
	short = slices.DeleteFunc(short, func(r helper.InsufficientResource) bool {
		_, known := node.Status.Allocatable[r.ResourceName]
		return !known && v1helper.IsExtendedResourceName(r.ResourceName)
	})
	if len(short) > 0 {
		r := short[0]
		err := lifecycle.InsufficientResourceError{ResourceName: r.ResourceName, Requested: r.Requested, Used: r.Used, Capacity: r.Capacity}
		return lifecycle.InsufficientResourcePrefix + string(r.ResourceName), err.Error()
	}
	return "", ""
}

func predicateFailed(predicate, why string) (reason, message string) {
	err := lifecycle.PredicateFailureError{PredicateName: predicate, PredicateDesc: why}
	return predicate, err.Error()
}
