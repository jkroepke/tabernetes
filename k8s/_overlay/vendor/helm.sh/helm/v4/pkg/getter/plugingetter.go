package getter

import "helm.sh/helm/v4/pkg/cli"

// collectGetterPlugins finds nothing: there are no plugins of helm here.
func collectGetterPlugins(*cli.EnvSettings) (Providers, error) { return nil, nil }
