package main

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path"
	"slices"
	"sort"
	"strconv"
	"strings"
	"syscall/js"
	"time"

	authenticationv1 "k8s.io/api/authentication/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/component-helpers/storage/ephemeral"
	podutil "k8s.io/kubernetes/pkg/api/v1/pod"
	resourcehelper "k8s.io/kubernetes/pkg/api/v1/resource"
	v1helper "k8s.io/kubernetes/pkg/apis/core/v1/helper"
	"k8s.io/kubernetes/pkg/fieldpath"
	"k8s.io/kubernetes/pkg/kubelet/envvars"
	envutil "k8s.io/kubernetes/pkg/kubelet/util/env"
	"k8s.io/kubernetes/pkg/securitycontext"
	"k8s.io/kubernetes/third_party/forked/golang/expansion"
	"k8s.io/utils/ptr"
)

// The environment and the volumes of the containers of a tab pod, as the
// kubelet makes them: env with $(VAR), valueFrom and envFrom of ConfigMaps,
// Secrets, the downward API and the resources, and the Services; the volumes configMap,
// secret, downwardAPI, projected (with the token of the service account)
// and emptyDir. The page puts the files of the volumes into the root file
// system of the VM (podworker.ts), and init binds them into the containers
// (vm/init/init.c). volumes.go keeps the files up to date.

// volDir is where the page puts the volume name in the VM.
func volDir(name string) string { return "/.tabernetes/v/" + name }

// supportedVolume tells whether the tab node has the volume.
func supportedVolume(v corev1.Volume) bool {
	s := v.VolumeSource
	return s.ConfigMap != nil || s.Secret != nil || s.DownwardAPI != nil || s.Projected != nil || s.EmptyDir != nil || s.PersistentVolumeClaim != nil ||
		s.Ephemeral != nil || s.HostPath != nil || s.Image != nil
}

// unsupportedVolumes lists what the tab node does not have.
func unsupportedVolumes(pod *corev1.Pod) []string {
	var out []string
	for _, v := range pod.Spec.Volumes {
		if !supportedVolume(v) {
			out = append(out, "volume "+v.Name)
		}
	}
	return out
}

// podConfig is the env of each container and the files of the volumes.
type podConfig struct {
	env     map[string][]string // of the first containers (firstCtrs)
	errs    []*configError      // why some of them have none
	volumes map[string]vmVolume
}

type vmVolume struct {
	files     []vmFile // nil for an emptyDir
	dirs      []string // where other volumes are mounted in files (nestedDirs)
	pv        string   // a PersistentVolume of the browser (provision.go)
	medium    string
	sizeLimit int64
	fsGroup   *int64
	host      *hostEntry // a hostPath (hostpath.go)
	image     bool       // an image volume (imagevol.go)
}

type vmFile struct {
	path string
	fileAttr
	data []byte
}

// fileAttr has the mode and the owner of a file of a volume.
type fileAttr struct {
	mode int32
	uid  int64
}

func attrOf(defaultMode *int32, defaultUser *int64) fileAttr {
	return fileAttr{ptr.Deref(defaultMode, 0o644), ptr.Deref(defaultUser, 0)}
}

// item is a for an item of the volume that may have a mode and an owner of its own.
func (a fileAttr) item(mode *int32, user *int64) fileAttr {
	return fileAttr{ptr.Deref(mode, a.mode), ptr.Deref(user, a.uid)}
}

func (f vmFile) equal(o vmFile) bool {
	return f.path == o.path && f.fileAttr == o.fileAttr && bytes.Equal(f.data, o.data)
}

// configJS is cfg for the page (podworker.ts): for each container its env
// and its command and args with $(VAR) expanded, and the volumes.
func (tp *tabPod) configJS(cfg *podConfig) js.Value {
	strs := func(l []string) []any {
		out := make([]any, len(l))
		for i, s := range l {
			out[i] = s
		}
		return out
	}
	ctrs := map[string]any{}
	tp.mu.Lock()
	for _, c := range tp.ctrs {
		e, ok := cfg.env[c.spec.Name]
		if !ok {
			continue
		}
		ctrs[c.spec.Name] = map[string]any{
			"env":     strs(e),
			"command": strs(expandAll(c.spec.Command, e)),
			"args":    strs(expandAll(c.spec.Args, e)),
			// a subPathExpr needs the env
			"mounts": tp.vmMounts(c, e),
		}
	}
	all := maps.Clone(cfg.volumes)
	if all == nil {
		all = map[string]vmVolume{}
	}
	for _, c := range tp.ctrs {
		if c.kind != ctrEphemeral {
			all[cgroupVolume(c.spec.Name)] = vmVolume{files: cgroupFiles(tp.spec, &c.spec)}
		}
	}
	tp.mu.Unlock()
	vols, files := map[string]any{}, map[string][]vmFile{}
	for name, v := range all {
		vols[name] = v.js()
		if v.files != nil {
			files[name] = v.files
		}
	}
	tp.mu.Lock()
	tp.files = files
	tp.mu.Unlock()
	var skip []any
	for _, e := range cfg.errs {
		skip = append(skip, e.ctr.spec.Name)
	}
	return js.ValueOf(map[string]any{"containers": ctrs, "volumes": vols, "skip": skip})
}

// configError is a container whose config cannot be made, as the kubelet
// calls it CreateContainerConfigError.
type configError struct {
	ctr *tabCtr
	err error
}

func (e *configError) Error() string { return e.err.Error() }

// needsAPI tells whether the config of the pod needs the API server.
func (tp *tabPod) needsAPI() bool {
	if tp.serviceLinks() && !clusterNetReady() {
		return true
	}
	tp.mu.Lock()
	first := tp.firstCtrs()
	tp.mu.Unlock()
	for _, c := range first {
		if len(c.spec.EnvFrom) > 0 {
			return true
		}
		for _, e := range c.spec.Env {
			if e.ValueFrom != nil && (e.ValueFrom.ConfigMapKeyRef != nil || e.ValueFrom.SecretKeyRef != nil) {
				return true
			}
		}
	}
	for _, v := range tp.pod.Spec.Volumes {
		if v.ConfigMap != nil || v.Secret != nil || v.Projected != nil || v.PersistentVolumeClaim != nil || v.Ephemeral != nil || v.HostPath != nil {
			return true
		}
	}
	return false
}

// localConfig is the config of a pod that needs nothing of the API server;
// pending tells that it does, and the config comes later (apiConfig).
func (tp *tabPod) localConfig() (cfg *podConfig, pending bool) {
	if tp.needsAPI() {
		return nil, true
	}
	cfg, err := tp.apiConfig(context.Background(), 0)
	if err != nil || len(cfg.errs) > 0 {
		return nil, true
	}
	return cfg, false
}

// apiConfig makes the config of the pod for its sandbox gen, which gets the volumes.
func (tp *tabPod) apiConfig(ctx context.Context, gen int) (*podConfig, error) {
	cfg := &podConfig{env: map[string][]string{}, volumes: map[string]vmVolume{}}
	links, err := tp.serviceEnv(ctx)
	if err != nil {
		return nil, err
	}
	tp.mu.Lock()
	first := tp.firstCtrs()
	tp.mu.Unlock()
	for _, c := range first {
		env, err := tp.containerEnv(ctx, c, links)
		if err != nil {
			cfg.errs = append(cfg.errs, &configError{c, err})
			continue
		}
		cfg.env[c.spec.Name] = env
	}
	for _, v := range tp.pod.Spec.Volumes {
		if !supportedVolume(v) {
			continue
		}
		vol, err := tp.volume(ctx, v, gen)
		if err != nil {
			// let go of the claims of this try: two pods that wait for the
			// volume of each other would wait forever
			tp.releaseVolumes(gen)
			return nil, fmt.Errorf("MountVolume.SetUp failed for volume %q : %w", v.Name, err)
		}
		if vol.files != nil {
			vol.dirs = nestedDirs(&tp.pod.Spec, v.Name)
		}
		cfg.volumes[v.Name] = vol
	}
	return cfg, nil
}

// envRefs read the objects that the variables of a container name.
type envRefs struct {
	configMap func(name string) (*corev1.ConfigMap, error)
	secret    func(name string) (*corev1.Secret, error)
}

// once calls get only the first time for a name.
func once[T any](get func(string) (T, error)) func(string) (T, error) {
	type result struct {
		v   T
		err error
	}
	done := map[string]result{}
	return func(name string) (T, error) {
		r, ok := done[name]
		if !ok {
			r.v, r.err = get(name)
			done[name] = r
		}
		return r.v, r.err
	}
}

// containerEnv is the environment of c, in the order of the kubelet:
// envFrom, then env, each $(VAR) expanded by those before, then the
// variables of the Services.
func (tp *tabPod) containerEnv(ctx context.Context, c *tabCtr, links []corev1.EnvVar) ([]string, error) {
	vars := map[string]string{}
	var order []string
	set := func(k, v string) {
		if _, ok := vars[k]; !ok {
			order = append(order, k)
		}
		vars[k] = v
	}
	// one read for all variables of an object, as with the cache of the kubelet
	refs := envRefs{
		configMap: once(func(name string) (*corev1.ConfigMap, error) {
			return tp.n.cs.CoreV1().ConfigMaps(tp.namespace).Get(ctx, name, metav1.GetOptions{})
		}),
		secret: once(func(name string) (*corev1.Secret, error) {
			return tp.n.cs.CoreV1().Secrets(tp.namespace).Get(ctx, name, metav1.GetOptions{})
		}),
	}
	for _, from := range c.spec.EnvFrom {
		var data map[string]string
		switch {
		case from.ConfigMapRef != nil:
			cm, err := refs.configMap(from.ConfigMapRef.Name)
			if err != nil {
				if apierrors.IsNotFound(err) && ptr.Deref(from.ConfigMapRef.Optional, false) {
					continue
				}
				return nil, notFound("configmap", from.ConfigMapRef.Name, err)
			}
			data = cm.Data
		case from.SecretRef != nil:
			s, err := refs.secret(from.SecretRef.Name)
			if err != nil {
				if apierrors.IsNotFound(err) && ptr.Deref(from.SecretRef.Optional, false) {
					continue
				}
				return nil, notFound("secret", from.SecretRef.Name, err)
			}
			data = map[string]string{}
			for k, v := range s.Data {
				data[k] = string(v)
			}
		}
		keys := make([]string, 0, len(data))
		for k := range data {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			set(from.Prefix+k, data[k])
		}
	}
	services := map[string]string{}
	for _, e := range links {
		services[e.Name] = e.Value
	}
	mapping := expansion.MappingFuncFor(vars, services)
	for _, e := range c.spec.Env {
		v, err := tp.envValue(ctx, c, refs, e, mapping)
		if err != nil {
			return nil, err
		}
		if v != nil {
			set(e.Name, *v)
		}
	}
	for _, e := range links {
		if _, ok := vars[e.Name]; !ok {
			set(e.Name, e.Value)
		}
	}
	env := make([]string, 0, len(order))
	for _, k := range order {
		env = append(env, k+"="+vars[k])
	}
	for _, m := range c.spec.VolumeMounts {
		if _, err := subPath(m, env); err != nil {
			return nil, err
		}
	}
	return env, nil
}

// subPath is the subPath of m; env expands a subPathExpr. The container
// waits while a variable of it has no value, as with the kubelet.
func subPath(m corev1.VolumeMount, env []string) (string, error) {
	sub := m.SubPath
	if m.SubPathExpr != "" {
		var missing []string
		vars := envVars(env)
		sub = expansion.Expand(m.SubPathExpr, func(k string) string {
			if vars[k] == "" && !slices.Contains(missing, k) {
				missing = append(missing, k)
			}
			return vars[k]
		})
		if len(missing) > 0 {
			slices.Sort(missing)
			return "", fmt.Errorf("missing value for %s", strings.Join(missing, ", "))
		}
	}
	if path.IsAbs(sub) {
		return "", fmt.Errorf("error SubPath `%s` must not be an absolute path", sub)
	}
	if slices.Contains(strings.Split(sub, "/"), "..") {
		return "", fmt.Errorf("unable to provision SubPath `%s`: must not contain '..'", sub)
	}
	return sub, nil
}

// kubernetesService is what the variables say about the Service of the API
// server, which every pod gets: programs find the API server with them.
var kubernetesService = &corev1.Service{
	ObjectMeta: metav1.ObjectMeta{Name: "kubernetes", Namespace: metav1.NamespaceDefault},
	Spec:       corev1.ServiceSpec{ClusterIP: kubernetesIP, Ports: []corev1.ServicePort{{Name: "https", Port: 443, Protocol: corev1.ProtocolTCP}}},
}

func (tp *tabPod) serviceLinks() bool { return ptr.Deref(tp.pod.Spec.EnableServiceLinks, true) }

// serviceEnv are the variables of the Services: of the API server, and,
// unless enableServiceLinks is false, of the ones in the namespace of the
// pod that have an IP (getServiceEnvVarMap of the kubelet).
func (tp *tabPod) serviceEnv(ctx context.Context) ([]corev1.EnvVar, error) {
	services := []*corev1.Service{kubernetesService}
	if tp.serviceLinks() {
		all, err := tp.servicesOf(ctx, tp.namespace)
		if err != nil {
			return nil, err
		}
		slices.SortFunc(all, func(a, b *corev1.Service) int { return strings.Compare(a.Name, b.Name) })
		for _, s := range all {
			if v1helper.IsServiceIPSet(s) && (s.Name != kubernetesService.Name || s.Namespace != kubernetesService.Namespace) {
				services = append(services, s)
			}
		}
	}
	return envvars.FromServices(services), nil
}

// servicesOf returns the Services of a namespace: from the informer of the
// cluster network, or from the API server while that does not run yet (the
// first pod of a session).
func (tp *tabPod) servicesOf(ctx context.Context, ns string) ([]*corev1.Service, error) {
	var out []*corev1.Service
	if clusterNetReady() {
		if cc, err := clusterNet(ctx); err == nil {
			for _, o := range cc.svcs.List() {
				if s := o.(*corev1.Service); s.Namespace == ns {
					out = append(out, s)
				}
			}
			return out, nil
		}
	}
	l, err := tp.n.cs.CoreV1().Services(ns).List(ctx, metav1.ListOptions{ResourceVersion: "0"})
	if err != nil {
		return nil, err
	}
	for i := range l.Items {
		out = append(out, &l.Items[i])
	}
	return out, nil
}

func notFound(kind, name string, err error) error {
	if apierrors.IsNotFound(err) {
		return fmt.Errorf("%s %q not found", kind, name)
	}
	return err
}

// envValue is the value of e, or nil for an optional one that is missing.
func (tp *tabPod) envValue(ctx context.Context, c *tabCtr, refs envRefs, e corev1.EnvVar, mapping func(string) string) (*string, error) {
	if e.ValueFrom == nil {
		v := expansion.Expand(e.Value, mapping)
		return &v, nil
	}
	f := e.ValueFrom
	switch {
	case f.FieldRef != nil:
		v, err := tp.fieldValue(f.FieldRef.FieldPath)
		return &v, err
	case f.ResourceFieldRef != nil:
		v, err := resourcehelper.ExtractResourceValueByContainerNameAndNodeAllocatable(f.ResourceFieldRef, tp.pod, cmp.Or(f.ResourceFieldRef.ContainerName, c.spec.Name), tp.allocatable())
		if f.ResourceFieldRef.ContainerName == "" {
			v, err = resourcehelper.ExtractResourceValueByContainerNameAndNodeAllocatable(f.ResourceFieldRef, tp.pod, c.spec.Name, tp.allocatable())
		}
		return &v, err
	case f.ConfigMapKeyRef != nil:
		r := f.ConfigMapKeyRef
		cm, err := refs.configMap(r.Name)
		if err != nil {
			if apierrors.IsNotFound(err) && ptr.Deref(r.Optional, false) {
				return nil, nil
			}
			return nil, notFound("configmap", r.Name, err)
		}
		v, ok := cm.Data[r.Key]
		if !ok {
			if b, ok := cm.BinaryData[r.Key]; ok {
				v := string(b)
				return &v, nil
			}
			if ptr.Deref(r.Optional, false) {
				return nil, nil
			}
			return nil, fmt.Errorf("couldn't find key %s in ConfigMap %s/%s", r.Key, tp.namespace, r.Name)
		}
		return &v, nil
	case f.SecretKeyRef != nil:
		r := f.SecretKeyRef
		s, err := refs.secret(r.Name)
		if err != nil {
			if apierrors.IsNotFound(err) && ptr.Deref(r.Optional, false) {
				return nil, nil
			}
			return nil, notFound("secret", r.Name, err)
		}
		b, ok := s.Data[r.Key]
		if !ok {
			if ptr.Deref(r.Optional, false) {
				return nil, nil
			}
			return nil, fmt.Errorf("couldn't find key %s in Secret %s/%s", r.Key, tp.namespace, r.Name)
		}
		v := string(b)
		return &v, nil
	case f.FileKeyRef != nil:
		return tp.fileKey(ctx, f.FileKeyRef)
	}
	return nil, nil
}

// fileKey is a variable of an env file in a volume, which a container before
// this one wrote.
func (tp *tabPod) fileKey(ctx context.Context, r *corev1.FileKeySelector) (*string, error) {
	data, err := []byte(nil), os.ErrNotExist // no container ran yet
	if v, ok := tp.running().(*vmPod); ok {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		data, err = v.readVolume(ctx, r.VolumeName, r.Path)
	}
	var v string
	found := false
	if err == nil {
		v, found, err = parseEnvFile(data, r.Key)
	}
	optional := ptr.Deref(r.Optional, false)
	switch {
	case err != nil && !(optional && errors.Is(err, os.ErrNotExist)):
		return nil, errors.New("couldn't parse env file")
	case found:
		return &v, nil
	case optional:
		return nil, nil
	}
	return nil, fmt.Errorf("environment variable key %q not found in file %q", r.Key, r.Path)
}

// parseEnvFile finds key in an env file. The parser of the kubelet takes the path
// of a file.
func parseEnvFile(data []byte, key string) (string, bool, error) {
	f, err := os.CreateTemp("", "env-")
	if err != nil {
		return "", false, err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if err := errors.Join(err, f.Close()); err != nil {
		return "", false, err
	}
	return envutil.ParseEnv(f.Name(), key)
}

// fieldValue is a field of the downward API.
func (tp *tabPod) fieldValue(p string) (string, error) {
	switch p {
	case "spec.nodeName":
		return tp.n.name, nil
	case "spec.serviceAccountName":
		return tp.pod.Spec.ServiceAccountName, nil
	case "status.podIP", "status.podIPs":
		return tp.ip, nil
	case "status.hostIP", "status.hostIPs":
		return tp.n.ip, nil
	}
	return fieldpath.ExtractFieldPathAsString(tp.pod, p)
}

// allocatable is what a container without limits gets in the downward API:
// the VM of a pod (podworker.ts) and the one CPU of the tab.
func (tp *tabPod) allocatable() corev1.ResourceList {
	l := corev1.ResourceList{
		corev1.ResourceCPU:              resource.MustParse("1"),
		corev1.ResourceMemory:           *resource.NewQuantity(tp.n.defaultMemory(), resource.BinarySI),
		corev1.ResourceEphemeralStorage: *resource.NewQuantity(nodeStorage, resource.BinarySI),
	}
	if r := tp.pod.Spec.Resources; r != nil { // limits of the whole pod
		for name := range l {
			if q, ok := r.Limits[name]; ok && !q.IsZero() {
				l[name] = q
			}
		}
	}
	return l
}

// envVars has the values of env by name.
func envVars(env []string) map[string]string {
	vars := map[string]string{}
	for _, e := range env {
		k, v, _ := strings.Cut(e, "=")
		vars[k] = v
	}
	return vars
}

// expandAll expands $(VAR) in command and args with the env of the
// container.
func expandAll(l []string, env []string) []string {
	m := expansion.MappingFuncFor(envVars(env))
	out := make([]string, len(l))
	for i, s := range l {
		out[i] = expansion.Expand(s, m)
	}
	return out
}

// user is runAsUser[:runAsGroup] of the container or the pod, or "" for
// the user of the image.
func (tp *tabPod) user(c *tabCtr) string {
	var uid, gid *int64
	if sc := tp.pod.Spec.SecurityContext; sc != nil {
		uid, gid = sc.RunAsUser, sc.RunAsGroup
	}
	if sc := c.spec.SecurityContext; sc != nil {
		if sc.RunAsUser != nil {
			uid = sc.RunAsUser
		}
		if sc.RunAsGroup != nil {
			gid = sc.RunAsGroup
		}
	}
	switch {
	case uid == nil:
		return ""
	case gid == nil:
		return strconv.FormatInt(*uid, 10)
	}
	return strconv.FormatInt(*uid, 10) + ":" + strconv.FormatInt(*gid, 10)
}

// nestedDirs are the directories that the read-only volume name needs, because
// a container mounts another volume below it: nobody can make them later
// (getNestedMountpoints of the kubelet).
func nestedDirs(spec *corev1.PodSpec, name string) []string {
	var out []string
	podutil.VisitContainers(spec, podutil.AllFeatureEnabledContainers(), func(c *corev1.Container, _ podutil.ContainerType) bool {
		mounts := orderedMounts(c.VolumeMounts)
		for _, m := range mounts {
			if m.Name != name {
				continue
			}
			var dirs []string
			for _, nested := range mounts {
				dir, ok := strings.CutPrefix(path.Clean(nested.MountPath), path.Clean(m.MountPath)+"/")
				// one in another nested volume is a directory of that volume
				if ok && !slices.ContainsFunc(dirs, func(d string) bool { return strings.HasPrefix(dir, d+"/") }) {
					dirs = append(dirs, dir)
				}
			}
			out = append(out, dirs...)
		}
		return true
	})
	return out
}

// orderedMounts sorts mounts like containerd: /a before /a/b, because a mount
// hides the ones below it.
func orderedMounts(mounts []corev1.VolumeMount) []corev1.VolumeMount {
	depth := func(m corev1.VolumeMount) int { return strings.Count(path.Clean(m.MountPath), "/") }
	return slices.SortedStableFunc(slices.Values(mounts), func(a, b corev1.VolumeMount) int { return depth(a) - depth(b) })
}

// nodeVolume has the files that a node mounts into every container. It is no
// name for a volume of a pod.
const nodeVolume = ".node"

type nodeFile struct{ mountPath, file, text string }

// nodeFiles are the files of nodeVolume, the same for all containers of the
// pod. Their paths end like the ones of the kubelet and containerd, because
// programs look into /proc/self/mountinfo for the ID of their sandbox and of
// their pod.
func (tp *tabPod) nodeFiles() []nodeFile {
	sandbox := "sandboxes/" + containerID(tp.uid, "", tp.vmGen) + "/"
	return []nodeFile{
		{"/etc/hosts", "pods/" + string(tp.uid) + "/etc-hosts", tp.hostsFile()},
		{"/etc/hostname", sandbox + "hostname", tp.sandboxHostname() + "\n"},
		{"/etc/resolv.conf", sandbox + "resolv.conf", tp.resolvConf()},
	}
}

func (tp *tabPod) nodeFilesJS() map[string]any {
	m := map[string]any{}
	for _, f := range tp.nodeFiles() {
		m[f.file] = f.text
	}
	return m
}

// vmMounts are the volume mounts of c for init; env expands a subPathExpr.
func (tp *tabPod) vmMounts(c *tabCtr, env []string) []any {
	vols := map[string]corev1.Volume{nodeVolume: {VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}}
	for _, v := range tp.pod.Spec.Volumes {
		vols[v.Name] = v
	}
	mounts := slices.Clone(c.spec.VolumeMounts)
	for _, f := range tp.nodeFiles() {
		if !slices.ContainsFunc(mounts, func(m corev1.VolumeMount) bool { return path.Clean(m.MountPath) == f.mountPath }) {
			// with a read-only root, only /etc/hosts stays writable
			ro := ptr.Deref(c.security().ReadOnlyRootFilesystem, false) && f.mountPath != "/etc/hosts"
			mounts = append(mounts, corev1.VolumeMount{Name: nodeVolume, MountPath: f.mountPath, SubPath: f.file, ReadOnly: ro})
		}
	}
	if name := cgroupVolume(c.spec.Name); c.kind != ctrEphemeral && !slices.ContainsFunc(mounts, func(m corev1.VolumeMount) bool { return path.Clean(m.MountPath) == cgroupMount }) {
		vols[name] = corev1.Volume{VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}
		mounts = append(mounts, corev1.VolumeMount{Name: name, MountPath: cgroupMount, ReadOnly: true})
	}
	var out []any
	for _, m := range orderedMounts(mounts) {
		v, ok := vols[m.Name]
		if !ok || !supportedVolume(v) {
			continue
		}
		src := volDir(m.Name)
		if v.HostPath != nil {
			src = path.Join(src, hostName)
		}
		if sub, _ := subPath(m, env); sub != "" { // containerEnv has the error
			src = path.Join(src, path.Clean("/"+sub))
		}
		// configMap, secret, downwardAPI, projected and image volumes are read-only
		ro := m.ReadOnly || v.Image != nil || v.ConfigMap != nil || v.Secret != nil || v.DownwardAPI != nil || v.Projected != nil || v.PersistentVolumeClaim != nil && v.PersistentVolumeClaim.ReadOnly
		out = append(out, map[string]any{"src": src, "dst": m.MountPath, "ro": ro})
	}
	return out
}

// volume makes the files of v for the sandbox gen.
func (tp *tabPod) volume(ctx context.Context, v corev1.Volume, gen int) (vmVolume, error) {
	fsGroup := (*int64)(nil)
	if sc := tp.pod.Spec.SecurityContext; sc != nil {
		fsGroup = sc.FSGroup
	}
	s := v.VolumeSource
	switch {
	case s.PersistentVolumeClaim != nil:
		pv, err := tp.claimVolume(ctx, s.PersistentVolumeClaim.ClaimName, false, gen)
		return vmVolume{pv: pv, fsGroup: fsGroup}, err
	case s.Ephemeral != nil:
		pv, err := tp.claimVolume(ctx, ephemeral.VolumeClaimName(tp.pod, &v), true, gen)
		return vmVolume{pv: pv, fsGroup: fsGroup}, err
	case s.HostPath != nil: // the kubelet leaves the owner of the files alone
		host, err := tp.hostPath(ctx, s.HostPath)
		return vmVolume{host: host}, err
	case s.Image != nil:
		return vmVolume{image: true}, nil
	case s.EmptyDir != nil:
		vol := vmVolume{medium: string(s.EmptyDir.Medium), fsGroup: fsGroup}
		if s.EmptyDir.Medium == corev1.StorageMediumMemory {
			vol.sizeLimit = memoryVolumeSize(&tp.pod.Spec, s.EmptyDir.SizeLimit, tp.n.defaultMemory())
		}
		return vol, nil
	case s.ConfigMap != nil:
		files, err := tp.configMapFiles(ctx, s.ConfigMap.Name, s.ConfigMap.Items, s.ConfigMap.Optional, attrOf(s.ConfigMap.DefaultMode, s.ConfigMap.DefaultUser))
		return vmVolume{files: files, fsGroup: fsGroup}, err
	case s.Secret != nil:
		files, err := tp.secretFiles(ctx, s.Secret.SecretName, s.Secret.Items, s.Secret.Optional, attrOf(s.Secret.DefaultMode, s.Secret.DefaultUser))
		return vmVolume{files: files, fsGroup: fsGroup}, err
	case s.DownwardAPI != nil:
		files, err := tp.downwardFiles(s.DownwardAPI.Items, attrOf(s.DownwardAPI.DefaultMode, s.DownwardAPI.DefaultUser))
		return vmVolume{files: files, fsGroup: fsGroup}, err
	case s.Projected != nil:
		attr := attrOf(s.Projected.DefaultMode, s.Projected.DefaultUser)
		files := []vmFile{}
		for i, p := range s.Projected.Sources {
			var more []vmFile
			var err error
			switch {
			case p.ConfigMap != nil:
				more, err = tp.configMapFiles(ctx, p.ConfigMap.Name, p.ConfigMap.Items, p.ConfigMap.Optional, attr)
			case p.Secret != nil:
				more, err = tp.secretFiles(ctx, p.Secret.Name, p.Secret.Items, p.Secret.Optional, attr)
			case p.DownwardAPI != nil:
				more, err = tp.downwardFiles(p.DownwardAPI.Items, attr)
			case p.ServiceAccountToken != nil:
				more, err = tp.tokenFile(ctx, p.ServiceAccountToken, tp.privateFile(attr, s.Projected.DefaultUser, p.ServiceAccountToken.User))
			case p.ClusterTrustBundle != nil:
				more, err = tp.bundleFile(ctx, p.ClusterTrustBundle, tp.privateFile(attr, s.Projected.DefaultUser, p.ClusterTrustBundle.User))
			case p.PodCertificate != nil:
				more, err = tp.certFiles(ctx, v.Name, i, p.PodCertificate, tp.privateFile(attr, s.Projected.DefaultUser, p.PodCertificate.User))
			}
			if err != nil {
				return vmVolume{}, err
			}
			files = append(files, more...)
		}
		return vmVolume{files: files, fsGroup: fsGroup}, nil
	}
	return vmVolume{}, nil
}

// keyFiles maps the keys of a ConfigMap or Secret to files: all of them,
// or the items. missing is the error of the kubelet for a key that is not there.
func keyFiles(missing string, data map[string][]byte, items []corev1.KeyToPath, attr fileAttr, optional bool) ([]vmFile, error) {
	files := []vmFile{}
	if len(items) == 0 {
		keys := make([]string, 0, len(data))
		for k := range data {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			files = append(files, vmFile{k, attr, data[k]})
		}
		return files, nil
	}
	for _, it := range items {
		d, ok := data[it.Key]
		if !ok {
			if optional {
				continue
			}
			return nil, fmt.Errorf("%s: %s", missing, it.Key)
		}
		files = append(files, vmFile{path.Clean(it.Path), attr.item(it.Mode, it.User), d})
	}
	return files, nil
}

func (tp *tabPod) configMapFiles(ctx context.Context, name string, items []corev1.KeyToPath, optional *bool, attr fileAttr) ([]vmFile, error) {
	cm, err := tp.n.cs.CoreV1().ConfigMaps(tp.namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		if apierrors.IsNotFound(err) && ptr.Deref(optional, false) {
			return []vmFile{}, nil
		}
		return nil, notFound("configmap", name, err)
	}
	data := map[string][]byte{}
	for k, v := range cm.Data {
		data[k] = []byte(v)
	}
	for k, v := range cm.BinaryData {
		data[k] = v
	}
	return keyFiles("configmap references non-existent config key", data, items, attr, ptr.Deref(optional, false))
}

func (tp *tabPod) secretFiles(ctx context.Context, name string, items []corev1.KeyToPath, optional *bool, attr fileAttr) ([]vmFile, error) {
	s, err := tp.n.cs.CoreV1().Secrets(tp.namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		if apierrors.IsNotFound(err) && ptr.Deref(optional, false) {
			return []vmFile{}, nil
		}
		return nil, notFound("secret", name, err)
	}
	return keyFiles("references non-existent secret key", s.Data, items, attr, ptr.Deref(optional, false))
}

func (tp *tabPod) downwardFiles(items []corev1.DownwardAPIVolumeFile, attr fileAttr) ([]vmFile, error) {
	files := []vmFile{}
	for _, it := range items {
		var v string
		var err error
		switch {
		case it.FieldRef != nil:
			v, err = tp.fieldValue(it.FieldRef.FieldPath)
			if it.FieldRef.FieldPath == "metadata.labels" || it.FieldRef.FieldPath == "metadata.annotations" {
				v += "\n"
			}
		case it.ResourceFieldRef != nil:
			v, err = resourcehelper.ExtractResourceValueByContainerNameAndNodeAllocatable(it.ResourceFieldRef, tp.pod, it.ResourceFieldRef.ContainerName, tp.allocatable())
		}
		if err != nil {
			return nil, err
		}
		files = append(files, vmFile{path.Clean(it.Path), attr.item(it.Mode, it.User), []byte(v)})
	}
	return files, nil
}

// tokenFile asks for a token of the service account of the pod, bound to
// the pod, as the kubelet does for kube-api-access-<id>.
func (tp *tabPod) tokenFile(ctx context.Context, p *corev1.ServiceAccountTokenProjection, attr fileAttr) ([]vmFile, error) {
	sa := tp.pod.Spec.ServiceAccountName
	if sa == "" {
		sa = "default"
	}
	req := &authenticationv1.TokenRequest{Spec: authenticationv1.TokenRequestSpec{
		ExpirationSeconds: p.ExpirationSeconds,
		BoundObjectRef:    &authenticationv1.BoundObjectReference{Kind: "Pod", APIVersion: "v1", Name: tp.name, UID: tp.uid},
	}}
	if p.Audience != "" {
		req.Spec.Audiences = []string{p.Audience}
	}
	token, err := tp.token(ctx, fmt.Sprint(p.Audience, " ", ptr.Deref(p.ExpirationSeconds, 0)), func(ctx context.Context) (string, time.Time, error) {
		tr, err := tp.n.cs.CoreV1().ServiceAccounts(tp.namespace).CreateToken(ctx, sa, req, metav1.CreateOptions{})
		if err != nil {
			return "", time.Time{}, fmt.Errorf("failed to fetch token: %w", err)
		}
		return tr.Status.Token, tr.Status.ExpirationTimestamp.Time, nil
	})
	if err != nil {
		return nil, err
	}
	return []vmFile{{path.Clean(p.Path), attr, []byte(token)}}, nil
}

// privateFile is attr for a file that only the pod may read: it belongs to the
// user of the volume, or else to the one user that all containers have
// (FsUserFrom of the kubelet, pkg/volume/util). With such a user or an fsGroup
// nobody else can read it.
func (tp *tabPod) privateFile(attr fileAttr, users ...*int64) fileAttr {
	user := (*int64)(nil)
	podutil.VisitContainers(&tp.pod.Spec, podutil.AllContainers, func(c *corev1.Container, _ podutil.ContainerType) bool {
		u, ok := securitycontext.DetermineEffectiveRunAsUser(tp.pod, c)
		if !ok || user != nil && *user != *u {
			user = nil
			return false
		}
		user = u
		return true
	})
	for _, u := range users {
		if u != nil {
			user = u
		}
	}
	if sc := tp.pod.Spec.SecurityContext; user != nil || sc != nil && sc.FSGroup != nil {
		attr.mode = 0o600
	}
	attr.uid = ptr.Deref(user, 0)
	return attr
}
