package filesys

// CloneGit clones ref of repo into a new directory: a page cannot run git. It
// is here because the package of the cloner is internal.
var CloneGit func(repo, ref string) (dir string, err error)
