package polymorphichelpers

import (
	"io"
	"os"

	corev1client "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/rest"
)

// clientWithErrOut is a client that knows the stderr of its kubectl: every
// kubectl of the page runs in one process.
type clientWithErrOut struct {
	corev1client.CoreV1Interface
	errOut io.Writer
}

// newClientWithErrOut takes the stderr from the warning handler, which each
// kubectl has for itself.
func newClientWithErrOut(c *rest.Config) (corev1client.CoreV1Interface, error) {
	client, err := corev1client.NewForConfig(c)
	if err != nil {
		return nil, err
	}
	if w, ok := c.WarningHandler.(interface{ ErrOut() io.Writer }); ok {
		return clientWithErrOut{client, w.ErrOut()}, nil
	}
	return client, nil
}

func errOutOf(client corev1client.CoreV1Interface) io.Writer {
	if c, ok := client.(clientWithErrOut); ok {
		return c.errOut
	}
	return os.Stderr
}
