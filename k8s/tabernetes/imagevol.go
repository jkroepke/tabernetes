package main

import (
	"errors"
	"fmt"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/kubernetes/pkg/util/parsers"
)

// Image volumes: the files of an image, read-only. The page pulls them beside
// the images of the containers, and the VM mounts their layers like the root of
// a container (volumeSpecs in web/src/vmworker.js). The kubelet pulls them
// before it creates a container, and tells their events on the pod.

// imageVol is an image volume of the pod. The page knows it by an index below
// -1, where the containers count from 0.
type imageVol struct {
	name string
	src  *corev1.ImageVolumeSource
	pull *imagePull
}

// Why a container whose image is there is not created yet (imagePull.hold): an
// image volume of the pod is missing, or its config cannot be made.
const waitForVolumes, waitForConfig = 1, 2

func imageVolIndex(i int) int { return -2 - i }

// newImageVols starts the pulls of the image volumes for a new VM, and says
// them for the page. tp.mu is held.
func (tp *tabPod) newImageVols() []any {
	tp.imageVols = nil
	var out []any
	for _, v := range tp.pod.Spec.Volumes {
		if v.Image == nil {
			continue
		}
		out = append(out, map[string]any{
			"index": imageVolIndex(len(tp.imageVols)), "name": v.Name, "image": v.Image.Reference, "pullPolicy": string(v.Image.PullPolicy),
		})
		tp.imageVols = append(tp.imageVols, &imageVol{v.Name, v.Image, newPull(tp.event, v.Image.Reference)})
	}
	if len(out) > 0 {
		for _, c := range tp.ctrs {
			if c.pull != nil {
				c.pull.hold(waitForVolumes, true)
			}
		}
	}
	return out
}

func (tp *tabPod) imageVolAt(i int) *imageVol {
	tp.mu.Lock()
	defer tp.mu.Unlock()
	if i = imageVolIndex(i); i >= 0 && i < len(tp.imageVols) {
		return tp.imageVols[i]
	}
	return nil
}

// imageVolPulled lets the containers go on once the last image volume is there.
func (tp *tabPod) imageVolPulled(v *imageVol, size int64) {
	v.pull.finish(size, 0, false)
	tp.mu.Lock()
	defer tp.mu.Unlock()
	for _, v := range tp.imageVols {
		if !v.pull.wasPulled() {
			return
		}
	}
	for _, c := range tp.ctrs {
		if c.pull != nil {
			c.pull.hold(waitForVolumes, false)
		}
	}
}

// mounting calls f for the containers that mount v.
func (tp *tabPod) mounting(v *imageVol, f func(c *tabCtr)) {
	for _, c := range tp.ctrs {
		for _, m := range c.spec.VolumeMounts {
			if m.Name == v.name && c.kind != ctrEphemeral {
				f(c)
				break
			}
		}
	}
}

func (tp *tabPod) imageVolFailed(v *imageVol, err error) {
	reason := "ErrImagePull"
	if _, ok := errors.AsType[errNeverPull](err); ok {
		reason = "ErrImageNeverPull"
		tp.event(corev1.EventTypeWarning, reason, err.Error())
	} else {
		tp.event(corev1.EventTypeWarning, "Failed", fmt.Sprintf("Failed to pull image %q: %v", v.src.Reference, err))
	}
	tp.imageVolWaits(v, reason, err.Error())
}

func (tp *tabPod) imageVolBackOff(v *imageVol, err error) {
	if _, ok := errors.AsType[errNeverPull](err); ok {
		return
	}
	msg := fmt.Sprintf("Back-off pulling image %q", v.src.Reference)
	tp.event(corev1.EventTypeNormal, "BackOff", msg)
	tp.imageVolWaits(v, "ImagePullBackOff", fmt.Sprintf("%s: ErrImagePull: %v", msg, err))
}

func (tp *tabPod) imageVolWaits(v *imageVol, reason, msg string) {
	tp.mounting(v, func(c *tabCtr) {
		c.event(corev1.EventTypeWarning, "Failed", "Error: "+reason)
		tp.setWaiting(c, reason, msg)
	})
}

// invalidImageVol tells whether an image volume has no valid name.
func (tp *tabPod) invalidImageVol() bool {
	invalid := false
	for _, v := range tp.pod.Spec.Volumes {
		if v.Image == nil {
			continue
		}
		if _, _, _, err := parsers.ParseImageName(v.Image.Reference); err != nil {
			msg := fmt.Sprintf("Failed to apply default image tag %q: %v", v.Image.Reference, err)
			tp.event(corev1.EventTypeWarning, "InspectFailed", msg)
			tp.imageVolWaits(&imageVol{name: v.Name, src: v.Image}, "InvalidImageName", msg)
			invalid = true
		}
	}
	return invalid
}
