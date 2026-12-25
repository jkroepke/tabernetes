package main

import (
	"context"
	"errors"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
)

func TestReads(t *testing.T) {
	src := func(s corev1.VolumeSource) corev1.Volume { return corev1.Volume{VolumeSource: s} }
	cm := func(name string) *corev1.ConfigMapProjection {
		return &corev1.ConfigMapProjection{LocalObjectReference: corev1.LocalObjectReference{Name: name}}
	}
	token := src(corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: []corev1.VolumeProjection{{ConfigMap: cm(rootCA)}}}})
	tp := &tabPod{pod: &corev1.Pod{Spec: corev1.PodSpec{Volumes: []corev1.Volume{token}}}}
	if tp.reads(false, "") || tp.reads(true, "") {
		t.Error("a pod with only its token reads a ConfigMap")
	}
	tp.pod.Spec.Volumes = append(tp.pod.Spec.Volumes,
		src(corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{SecretName: "a"}}),
		src(corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: []corev1.VolumeProjection{{ConfigMap: cm("b")}}}}))
	for _, c := range []struct {
		secret bool
		name   string
		want   bool
	}{{true, "a", true}, {false, "a", false}, {false, "b", true}, {true, "b", false}, {false, "", true}} {
		if got := tp.reads(c.secret, c.name); got != c.want {
			t.Errorf("reads(%v, %q) = %v", c.secret, c.name, got)
		}
	}
}

func TestToken(t *testing.T) {
	tp, calls, fail := &tabPod{}, 0, error(nil)
	get := func(ttl time.Duration) string {
		token, err := tp.token(context.Background(), "key", func(context.Context) (string, time.Time, error) {
			calls++
			return string(rune('a' + calls - 1)), time.Now().Add(ttl), fail
		})
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	if got := get(time.Hour) + get(time.Hour); got != "aa" {
		t.Errorf("a token that is fresh: %s", got)
	}
	if left := time.Until(tp.nextToken()); left < 47*time.Minute || left > 48*time.Minute {
		t.Errorf("a token for an hour is old in %v", left)
	}
	tp.tokens["key"] = podToken{"a", time.Now()}
	if got := get(48 * time.Hour); got != "b" {
		t.Errorf("a token that is old: %s", got)
	}
	if left := time.Until(tp.nextToken()); left > 24*time.Hour {
		t.Errorf("a token for two days is old in %v", left)
	}
	tp.tokens["key"], fail = podToken{"b", time.Now()}, errors.New("no")
	if got := get(time.Hour) + get(time.Hour); got != "bb" || calls != 3 {
		t.Errorf("an old token and an error: %s after %d calls", got, calls)
	}
}
