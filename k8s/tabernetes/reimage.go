package main

import (
	"fmt"
	"slices"
	"time"

	corev1 "k8s.io/api/core/v1"
)

// The image is the one part of a container that a pod may change while it
// exists (kubectl set image pod/web web=nginx, or kubectl edit after a typo).
// The kubelet kills a container whose image changed and starts it with the
// new one, whatever the restart policy says; a container that waits for its
// image, or for a restart, starts with the new one at once. The other
// containers go on: the VM gets the image as another container (its index is
// a new one), as it gets the image of kubectl debug.

// setImages takes over the images of pod that changed.
func (tp *tabPod) setImages(pod *corev1.Pod) {
	tp.mu.Lock()
	defer tp.mu.Unlock()
	if tp.specGen != pod.Generation {
		tp.specGen = pod.Generation
		go tp.update()
	}
	if _, ok := webllmModel(tp.main().spec.Image); ok {
		return // the model of this pod is not a container
	}
	for _, n := range slices.Concat(pod.Spec.InitContainers, pod.Spec.Containers) {
		c := tp.container(n.Name)
		if c == nil || c.spec.Image == n.Image {
			continue
		}
		c.spec.Image, c.pullBackoff = n.Image, 0
		tp.post(podEvent{kind: "image", ctr: c, i: -1})
		select {
		case tp.changed <- struct{}{}: // runVM may wait for it
		default:
		}
	}
}

// waitForNames waits until every image that the pod cannot do without has a
// valid name: a name such as Nginx never works. It returns false if the pod is
// gone meanwhile.
func (tp *tabPod) waitForNames() bool {
	for {
		select {
		case <-tp.changed: // the names are read now
		default:
		}
		invalid := false
		for _, c := range tp.ctrs {
			invalid = c.kind != ctrEphemeral && !tp.several() && tp.invalidImage(c) || invalid
		}
		invalid = tp.invalidImageVol() || invalid
		if !invalid {
			return tp.ctx.Err() == nil
		}
		select {
		case <-tp.ctx.Done():
			return false
		case <-tp.changed:
		}
	}
}

// renamed tells whether the pod has another image for c than the VM, which may
// have none for it yet.
// tp.mu is held.
func (c *tabCtr) renamed() bool { return c.vmImage != c.spec.Image }

// replaces tells whether c ends for an image that changed: not an init
// container that runs to its end. tp.mu is held.
func (c *tabCtr) replaces() bool {
	return c.renamed() && (c.kind == ctrRegular || c.sidecar)
}

// imageChanged starts c with its new image. It returns false if that needs a
// new sandbox: this one still pulls the image of its only container.
func (tp *tabPod) imageChanged(v *vmPod, c *tabCtr) bool {
	select {
	case <-tp.changed: // that is this event
	default:
	}
	tp.mu.Lock()
	fresh := c.pull != nil && !c.late && !c.pull.wasPulled()
	nothing := c.done || !c.renamed() || tp.down != nil
	up, started := c.up, c.gen == v.gen
	pending := c.pending && (c.pull == nil || c.pull.wasPulled())
	tp.mu.Unlock()
	switch {
	case nothing:
	case fresh:
		return false
	case up:
		tp.replace(v, c)
	case !pending && started:
		tp.startCtr(v, c)
	}
	return true
}

// renewed tells whether c ends to start again, whatever the restart policy
// says. tp.mu is held.
func (c *tabCtr) renewed() bool { return c.renew || c.replaces() }

// replace ends c, so that it starts again with its new image (the exit
// event).
func (tp *tabPod) replace(v *vmPod, c *tabCtr) {
	tp.mu.Lock()
	ok := c.replaces()
	tp.mu.Unlock()
	if !ok {
		return
	}
	go tp.renewCtr(v, c, fmt.Sprintf("Container %s definition changed, will be restarted", c.spec.Name))
}

// renewCtr ends c, within its grace period, so that it starts again.
func (tp *tabPod) renewCtr(v *vmPod, c *tabCtr, why string) {
	g := newGrace(podGrace(tp.pod))
	defer g.end()
	tp.killCtr(g, v, c, why, nil)
}

// leaveVM forgets the container that the VM has for c, or that it still pulls:
// c needs another one to start. tp.mu is held.
func (c *tabCtr) leaveVM() {
	c.index, c.vmImage = -1, ""
	c.held, c.pending = false, false
}

// addImage brings c into the VM that runs: a container behind the first ones
// (firstCtrs) when it is its turn, or one with another image. It starts once
// its image is there (the pulled event).
func (tp *tabPod) addImage(v *vmPod, c *tabCtr) {
	tp.mu.Lock()
	c.leaveVM()
	c.tries++
	tp.mu.Unlock()
	if tp.invalidImage(c) {
		tp.pass(v, c)
		return
	}
	tp.addToVM(v, c)
}

// addToVM hands c to the VM that runs, with its environment as it is now.
func (tp *tabPod) addToVM(v *vmPod, c *tabCtr) {
	links, err := tp.serviceEnv(tp.ctx)
	var env []string
	if err == nil {
		env, err = tp.containerEnv(tp.ctx, c, links)
	}
	if err != nil {
		tp.configFailed(v, c, err.Error())
		return
	}
	tp.mu.Lock()
	c.index = v.next
	v.next++
	c.pull = c.newPull()
	c.vmImage, c.status.Image = c.spec.Image, c.spec.Image
	c.late, c.held, c.imageUser, c.configErr = true, true, nil, ""
	if c.kind == ctrEphemeral {
		c.held, c.pending = false, true
	} else {
		c.backoff = 0
	}
	tp.mu.Unlock()
	m := tp.vmContainer(c, env)
	// the others start on command, once the user of the image is known
	m["start"] = c.kind == ctrEphemeral
	v.h.Call("add", m)
}

// configFailed tells that a part of the environment of c is missing, for
// example its ConfigMap, and tries again soon.
func (tp *tabPod) configFailed(v *vmPod, c *tabCtr, msg string) {
	tp.mu.Lock()
	news := c.configErr != msg
	c.configErr = msg
	c.leaveVM()
	tp.mu.Unlock()
	if news {
		c.event(corev1.EventTypeWarning, "Failed", "Error: "+msg)
		tp.setWaiting(c, "CreateContainerConfigError", msg)
	}
	watchConfigs() // the missing one may come before the next try
	tp.tryLater(v, c, configRetry)
	tp.pass(v, c)
}

// tryLater brings c into the VM after d, unless something else did it before.
// It returns whether that is still the plan.
func (tp *tabPod) tryLater(v *vmPod, c *tabCtr, d time.Duration) (waits func() bool) {
	tp.mu.Lock()
	c.tries++
	try := c.tries
	tp.mu.Unlock()
	waits = func() bool {
		tp.mu.Lock()
		defer tp.mu.Unlock()
		return c.tries == try && tp.vmGen == v.gen && tp.ctx.Err() == nil
	}
	time.AfterFunc(d, func() {
		if waits() {
			tp.post(podEvent{kind: "restart", gen: v.gen, ctr: c, run: c.run, i: -1})
		}
	})
	return waits
}

// addLater adds c again after a back-off: its image did not come.
func (tp *tabPod) addLater(v *vmPod, c *tabCtr, pullErr error) {
	tp.mu.Lock()
	if c.pullBackoff == 0 {
		c.pullBackoff = backoffStart
	}
	d := c.pullBackoff
	c.pullBackoff = min(c.pullBackoff*2, backoffMax)
	c.leaveVM()
	tp.mu.Unlock()
	waits := tp.tryLater(v, c, d)
	time.AfterFunc(failedPullFor(d), func() {
		if waits() {
			tp.pullBackOff(c, pullErr)
		}
	})
	tp.pass(v, c)
}
