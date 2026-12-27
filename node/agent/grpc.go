package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// The part of gRPC and Protocol Buffers that the API for snapshotters needs
// (snapshots.go), and a pull (vm.go): calls with one message in each direction,
// and fields that are strings, messages or integers. The gRPC module would add
// 2 MB to the download of the node image, a third of the agent.

// pbMessage has the fields of a message in their order.
type pbMessage []pbField

type pbField struct {
	num   int
	n     uint64 // of an integer
	bytes []byte // of a string or a message
}

var errProtobuf = errors.New("not a protobuf message")

func parsePB(b []byte) (pbMessage, error) {
	var m pbMessage
	for len(b) > 0 {
		tag, k := binary.Uvarint(b)
		if k <= 0 {
			return nil, errProtobuf
		}
		n, l := binary.Uvarint(b[k:])
		if l <= 0 {
			return nil, errProtobuf
		}
		b = b[k+l:]
		f := pbField{num: int(tag >> 3), n: n}
		switch tag & 7 {
		case 0:
		case 2:
			if n > uint64(len(b)) {
				return nil, errProtobuf
			}
			f.bytes, b = b[:n], b[n:]
		default:
			return nil, errProtobuf
		}
		m = append(m, f)
	}
	return m, nil
}

func (m pbMessage) all(num int) [][]byte {
	var all [][]byte
	for _, f := range m {
		if f.num == num {
			all = append(all, f.bytes)
		}
	}
	return all
}

func (m pbMessage) str(num int) string {
	s := ""
	for _, b := range m.all(num) {
		s = string(b)
	}
	return s
}

// strMap reads a map<string, string>: a message with the key and the value per entry.
func (m pbMessage) strMap(num int) map[string]string {
	out := map[string]string{}
	for _, b := range m.all(num) {
		if e, err := parsePB(b); err == nil {
			out[e.str(1)] = e.str(2)
		}
	}
	return out
}

func appendPB(b []byte, num int, data []byte) []byte {
	b = binary.AppendUvarint(b, uint64(num)<<3|2)
	b = binary.AppendUvarint(b, uint64(len(data)))
	return append(b, data...)
}

func appendPBInt(b []byte, num int, n int64) []byte {
	if n == 0 {
		return b
	}
	b = binary.AppendUvarint(b, uint64(num)<<3)
	return binary.AppendUvarint(b, uint64(n))
}

func appendPBMap(b []byte, num int, m map[string]string) []byte {
	for k, v := range m {
		b = appendPB(b, num, appendPB(appendPB(nil, 1, []byte(k)), 2, []byte(v)))
	}
	return b
}

// The codes of gRPC that containerd makes its own errors from.
const (
	grpcUnknown            = 2
	grpcInvalidArgument    = 3
	grpcNotFound           = 5
	grpcAlreadyExists      = 6
	grpcFailedPrecondition = 9
	grpcUnimplemented      = 12
)

type grpcError struct {
	code int
	msg  string
}

func (e *grpcError) Error() string { return e.msg }

func grpcErrorf(code int, format string, args ...any) error {
	return &grpcError{code, fmt.Sprintf(format, args...)}
}

// grpcFrame puts in front of a message what gRPC has there: a byte for its
// compression, which nobody turned on, and its length.
func grpcFrame(msg []byte) []byte {
	return append(binary.BigEndian.AppendUint32([]byte{0}, uint32(len(msg))), msg...)
}

func parseGRPC(b []byte) (pbMessage, error) {
	if len(b) < 5 || b[0] != 0 || int(binary.BigEndian.Uint32(b[1:])) != len(b)-5 {
		return nil, errProtobuf
	}
	return parsePB(b[5:])
}

// grpcClient calls the services behind a socket.
func grpcClient(socket string) *http.Client {
	var p http.Protocols
	p.SetUnencryptedHTTP2(true)
	return &http.Client{Transport: &http.Transport{
		Protocols: &p,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return new(net.Dialer).DialContext(ctx, "unix", socket)
		},
	}}
}

// grpcCall makes a call, for example /runtime.v1.ImageService/PullImage. An error
// of the server is a grpcError.
func grpcCall(ctx context.Context, client *http.Client, method string, msg []byte) (pbMessage, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost"+method, bytes.NewReader(grpcFrame(msg)))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/grpc")
	req.Header.Set("Te", "trailers")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	end := resp.Trailer
	if end.Get("Grpc-Status") == "" {
		end = resp.Header // an answer without a message has no trailers
	}
	code, err := strconv.Atoi(end.Get("Grpc-Status"))
	if err != nil {
		return nil, fmt.Errorf("no gRPC: %s", resp.Status)
	}
	if code != 0 {
		text := end.Get("Grpc-Message")
		if t, err := url.PathUnescape(text); err == nil {
			text = t
		}
		return nil, &grpcError{code, text}
	}
	return parseGRPC(b)
}

// grpcHandler answers the calls of a service. The server needs HTTP/2 without
// TLS (http.Protocols).
func grpcHandler(service string, call func(ctx context.Context, method string, req pbMessage) ([]byte, error)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Type", "application/grpc")
		h.Set("Trailer", "Grpc-Status, Grpc-Message")
		out, err := func() ([]byte, error) {
			method, ok := strings.CutPrefix(r.URL.Path, "/"+service+"/")
			if !ok {
				return nil, grpcErrorf(grpcUnimplemented, "unknown service %s", r.URL.Path)
			}
			b, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
			if err != nil {
				return nil, err
			}
			req, err := parseGRPC(b)
			if err != nil {
				return nil, err
			}
			return call(r.Context(), method, req)
		}()
		status := 0
		if err != nil {
			status = grpcUnknown
			if e, ok := errors.AsType[*grpcError](err); ok {
				status = e.code
			}
			h.Set("Grpc-Message", url.PathEscape(err.Error()))
		} else {
			_, _ = w.Write(grpcFrame(out))
		}
		h.Set("Grpc-Status", strconv.Itoa(status))
	})
}
