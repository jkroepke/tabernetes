package main

import "testing"

func TestTar(t *testing.T) {
	const tree = `mkdir -p d/sub; echo a > d/a; echo bb > d/sub/b; ln -s a d/l; chmod 755 d/sub/b; `
	for _, tc := range []struct {
		script, want string
		code         int
	}{
		{tree + `tar czf a.tgz d; tar tzf a.tgz`, "d/\nd/a\nd/l\nd/sub/\nd/sub/b\n", 0},
		{tree + `tar cfz a.tgz d; gzip -dc a.tgz | tar t`, "d/\nd/a\nd/l\nd/sub/\nd/sub/b\n", 0},
		{tree + `tar -cvf a.tar -C d a sub`, "a\nsub/\nsub/b\n", 0},
		{tree + `mkdir x; tar -cf - d | tar -xf - -C x; cat x/d/l x/d/sub/b`, "a\nbb\n", 0},
		{tree + `tar -czf a.tgz d; mkdir x; tar -xzvf a.tgz -C x --strip-components=1 d/sub; ls x x/sub`, "d/sub/\nd/sub/b\nx:\nsub\n\nx/sub:\nb\n", 0},
		{tree + `tar -caf a.tar.gz d/a; tar xOf a.tar.gz d/a`, "a\n", 0},
		{tree + `tar -czf a.tgz --exclude=sub --exclude 'l*' d; tar -tf a.tgz`, "d/\nd/a\n", 0},
		{tree + `touch -d 2026-01-02T03:04:05Z d/a; tar -cf a.tar d/a d/l; TZ=UTC tar -tvf a.tar | head -n 1 | cut -c1-39`, "-rw-r--r-- root/root         2 2026-01-\n", 0},
		{tree + `tar -cf a.tar d; tar -xf a.tar nope 2>&1`, "tar: nope: Not found in archive\ntar: Exiting with failure status due to previous errors\n", 2},
		{`tar -czf a.tgz 2>&1`, "tar: Cowardly refusing to create an empty archive\nTry 'tar --help' or 'tar --usage' for more information.\n", 2},
		{`tar xf nope.tar 2>&1`, "tar: nope.tar: Cannot open: No such file or directory\ntar: Error is not recoverable: exiting now\n", 2},
		{`echo hello > a; tar xzf a 2>&1 | head -n 1`, "tar: gzip: stdin: not in gzip format\n", 0},
		{`for i in 1 2 3 4 5 6 7 8 9 10; do seq 100; done > a; tar tf a 2>&1`, "tar: This does not look like a tar archive\ntar: Error is not recoverable: exiting now\n", 2},
		{`tar -cf a.tar nope 2>&1`, "tar: nope: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\n", 2},
	} {
		if got, code := sh(t, tc.script); got != tc.want || code != tc.code {
			t.Errorf("%s\n got %q (exit %d)\nwant %q (exit %d)", tc.script, got, code, tc.want, tc.code)
		}
	}
}
