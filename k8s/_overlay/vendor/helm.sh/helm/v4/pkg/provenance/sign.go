// Package provenance of tabernetes: the digests of helm, without the
// signatures (OpenPGP).
package provenance

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
)

var errNoSignatures = errors.New("signatures of charts do not work in the browser")

// Entity is the signer of a chart.
type Entity struct {
	Identities map[string]struct{}
	PrimaryKey struct{ Fingerprint []byte }
}

// Verification contains information about a verification operation.
type Verification struct {
	SignedBy           *Entity
	FileHash, FileName string
}

// Signatory signs and verifies charts.
type Signatory struct{}

// PassphraseFetcher returns a passphrase for decrypting keys.
type PassphraseFetcher func(name string) ([]byte, error)

// NewFromKeyring fails: there are no signatures here.
func NewFromKeyring(string, string) (*Signatory, error) { return nil, errNoSignatures }

// DecryptKey fails: there are no signatures here.
func (*Signatory) DecryptKey(PassphraseFetcher) error { return errNoSignatures }

// ClearSign fails: there are no signatures here.
func (*Signatory) ClearSign([]byte, string, []byte) (string, error) { return "", errNoSignatures }

// Verify fails: there are no signatures here.
func (*Signatory) Verify([]byte, []byte, string) (*Verification, error) {
	return nil, errNoSignatures
}

// DigestFile calculates the SHA256 hash of a file.
func DigestFile(filename string) (string, error) {
	f, err := os.Open(filename)
	if err != nil {
		return "", err
	}
	defer f.Close()
	return Digest(f)
}

// Digest calculates the SHA256 hash of a reader.
func Digest(in io.Reader) (string, error) {
	hash := sha256.New()
	if _, err := io.Copy(hash, in); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}
