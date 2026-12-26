// Package postrenderer of tabernetes: helm without plugins, which are
// programs.
package postrenderer

import (
	"bytes"
	"errors"

	"helm.sh/helm/v4/pkg/cli"
)

// PostRenderer changes the rendered manifests.
type PostRenderer interface {
	Run(renderedManifests *bytes.Buffer) (modifiedManifests *bytes.Buffer, err error)
}

// NewPostRendererPlugin fails: there are no plugins here.
func NewPostRendererPlugin(*cli.EnvSettings, string, ...string) (PostRenderer, error) {
	return nil, errors.New("plugins of helm do not work in the browser")
}
