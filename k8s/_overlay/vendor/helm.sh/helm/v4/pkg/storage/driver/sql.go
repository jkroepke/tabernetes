package driver

import (
	"errors"

	"helm.sh/helm/v4/internal/logging"
)

// SQL is not there in tabernetes: a page has no connection to a database.
type SQL struct {
	*Memory
	logging.LogHolder
}

// NewSQL fails.
func NewSQL(string, string) (*SQL, error) {
	return nil, errors.New("not available in the browser")
}
