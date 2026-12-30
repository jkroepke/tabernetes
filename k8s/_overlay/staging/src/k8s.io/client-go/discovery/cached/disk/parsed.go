package disk

import (
	"os"
	"sync"
	"time"

	"k8s.io/apimachinery/pkg/runtime"
)

// parsedFiles holds what is in the files of the cache, parsed (see patch.go).
var parsedFiles sync.Map // file name -> parsedFile

// parsedFile is one version of a file. Without an obj it has to be parsed.
type parsedFile struct {
	modTime time.Time
	size    int64
	obj     runtime.Object
}

func parsedFileOf(filename string, info os.FileInfo) parsedFile {
	if p, ok := parsedFiles.Load(filename); ok {
		if p := p.(parsedFile); p.modTime.Equal(info.ModTime()) && p.size == info.Size() {
			return p
		}
	}
	return parsedFile{modTime: info.ModTime(), size: info.Size()}
}

func (p parsedFile) keep(filename string, obj runtime.Object) {
	p.obj = obj
	parsedFiles.Store(filename, p)
}
