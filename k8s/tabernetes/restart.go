package main

import (
	corev1 "k8s.io/api/core/v1"
	podutil "k8s.io/kubernetes/pkg/api/v1/pod"
)

// restarts tells whether c starts again after it exited with code: its
// restartPolicyRules, its restartPolicy and the one of the pod, in this order.
func (tp *tabPod) restarts(c *tabCtr, code int) bool {
	tp.mu.Lock()
	down := tp.down != nil
	tp.mu.Unlock()
	switch {
	case down, c.kind == ctrEphemeral:
		return false
	case c.sidecar:
		return true
	case c.kind == ctrInit && code == 0:
		return false
	}
	return podutil.ContainerShouldRestart(c.spec, *tp.spec, int32(code))
}

// restartingAll is the kubelet's reason of the action RestartAllContainers, at
// the containers that it removed.
const restartingAll = "RestartingAllContainers"

// restartsAll tells whether a rule of c restarts all containers of the pod
// after it exited with code.
func (c *tabCtr) restartsAll(code int) bool {
	rule, ok := podutil.FindMatchingContainerRestartRule(c.spec, int32(code))
	return ok && rule.Action == corev1.ContainerRestartRuleActionRestartAllContainers
}

// podRestart is a restart of all containers of a pod in its sandbox, so its
// volumes and its address stay. It belongs to the loop of the pod.
type podRestart struct {
	counts map[*tabCtr]int32 // the restarts before
}

// restartAll ends the containers of the pod at once, now that source ended:
// without grace period and preStop hooks, the last one first.
func (tp *tabPod) restartAll(v *vmPod, source *tabCtr) *podRestart {
	r := &podRestart{counts: map[*tabCtr]int32{}}
	tp.mu.Lock()
	tp.restarting = true
	var up []*tabCtr
	for _, c := range tp.ctrs {
		if c.kind == ctrEphemeral {
			continue
		}
		r.counts[c] = c.status.RestartCount
		switch {
		case c.up && c != source:
			up = append([]*tabCtr{c}, up...)
		case c.held, c.pending && c.pull != nil && !c.pull.wasPulled():
			c.leaveVM() // it did not start yet
		}
	}
	tp.mu.Unlock()
	for _, c := range up {
		r.kill(v, c)
	}
	return r
}

func (r *podRestart) kill(v *vmPod, c *tabCtr) {
	if c.kind == ctrEphemeral {
		return
	}
	c.event(corev1.EventTypeNormal, "Killing", "killing")
	v.kill(c, 9)
}

// ended tells whether all containers ended. Then they are as new, and the
// init containers can run again.
func (r *podRestart) ended(tp *tabPod, v *vmPod) bool {
	tp.mu.Lock()
	for c := range r.counts {
		if c.up || c.pending {
			tp.mu.Unlock()
			return false
		}
	}
	for c, n := range r.counts {
		// what still comes from the run before does not count
		c.run++
		c.tries++
		c.gen, c.done = v.gen-1, false
		if c.status.State.Waiting != nil {
			continue // it did not run
		}
		const msg = "The container is removed because RestartAllContainers in place"
		c.status.State = corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: restartingAll, Message: msg}}
		c.status.LastTerminationState = corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: restartingAll, Message: msg, ExitCode: 137}}
		c.status.RestartCount = n + 1
	}
	tp.restarting = false
	tp.mu.Unlock()
	tp.update()
	return true
}
