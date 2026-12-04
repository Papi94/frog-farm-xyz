// Package mcp is a minimal Model Context Protocol server over stdio: newline-delimited JSON-RPC 2.0 with the methods
// initialize, notifications/initialized, ping, tools/list, and tools/call. It has no network listener and no
// dependency beyond the standard library.
//
// The server only frames messages. What a tool does, and the bytes it returns, belong to the Tools implementation, so
// a CLI that calls the same implementation prints the same bytes.
package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"sync"
)

// JSON-RPC 2.0 error codes.
const (
	CodeParseError     = -32700
	CodeInvalidRequest = -32600
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeInternalError  = -32603
)

// MaxMessageBytes bounds one inbound message line. Tool arguments are small; a larger line is refused and the
// connection closed, because the reader cannot find the next message boundary safely.
const MaxMessageBytes = 1 << 20

// LatestProtocolVersion is answered when the client asks for a version this server does not know.
const LatestProtocolVersion = "2025-06-18"

// ProtocolVersions are the MCP revisions this server can speak. Every listed revision accepts the subset used here.
var ProtocolVersions = []string{"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"}

// Tool is one entry of tools/list.
type Tool struct {
	Name        string          `json:"name"`
	Title       string          `json:"title,omitempty"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
	Annotations *Annotations    `json:"annotations,omitempty"`
}

// Annotations are behavioural hints for the host. They are hints only; the tool enforces its own rules.
type Annotations struct {
	ReadOnlyHint    bool `json:"readOnlyHint"`
	DestructiveHint bool `json:"destructiveHint"`
	IdempotentHint  bool `json:"idempotentHint"`
	OpenWorldHint   bool `json:"openWorldHint"`
}

// Result is a tool call's outcome. Text is the exact bytes of the single text content block. Structured, when set,
// is sent as structuredContent and must be the same JSON value as Text.
type Result struct {
	Text       []byte
	Structured json.RawMessage
	IsError    bool
}

// ErrUnknownTool is returned by Tools.Call for a name not in List. The server answers it with Invalid params.
var ErrUnknownTool = errors.New("unknown tool")

// Tools is the tool set a server exposes.
type Tools interface {
	List() []Tool
	// Call runs one tool. A tool-level refusal is a Result with IsError, not an error. An error is a protocol
	// failure: ErrUnknownTool, or an internal fault.
	Call(ctx context.Context, name string, args json.RawMessage) (Result, error)
}

// Info names the server in the initialize result.
type Info struct {
	Name         string
	Version      string
	Instructions string
}

// Server serves one stdio session.
type Server struct {
	tools Tools
	info  Info

	mu  sync.Mutex
	out *bufio.Writer
}

// NewServer returns a server for tools.
func NewServer(tools Tools, info Info) *Server {
	return &Server{tools: tools, info: info}
}

type request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// Serve reads requests from r until EOF or ctx ends and writes responses to w. Requests are handled in order, one at
// a time. It returns nil at EOF and ctx's error when ctx ends, even while a read from r is still blocked: the reader
// runs in its own goroutine, which the caller's process exit (or r's closing) ends.
func (s *Server) Serve(ctx context.Context, r io.Reader, w io.Writer) error {
	s.out = bufio.NewWriter(w)
	lines := make(chan []byte)
	done := make(chan error, 1)
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 0, 64<<10), MaxMessageBytes)
		for sc.Scan() {
			line := append([]byte(nil), sc.Bytes()...)
			select {
			case lines <- line:
			case <-stop:
				return
			}
		}
		done <- sc.Err()
	}()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-done:
			if errors.Is(err, bufio.ErrTooLong) {
				_ = s.write(response{JSONRPC: "2.0", ID: json.RawMessage("null"),
					Error: &rpcError{Code: CodeInvalidRequest, Message: "message too large"}})
			}
			return err
		case line := <-lines:
			line = bytes.TrimSpace(line)
			if len(line) == 0 {
				continue
			}
			if err := s.handle(ctx, line); err != nil {
				return err
			}
		}
	}
}

func (s *Server) handle(ctx context.Context, line []byte) error {
	if line[0] == '[' {
		// Batches were removed from MCP in 2025-06-18; answer once and continue.
		return s.write(errorResponse(json.RawMessage("null"), CodeInvalidRequest, "batch requests are not supported"))
	}
	var req request
	if err := json.Unmarshal(line, &req); err != nil {
		return s.write(errorResponse(json.RawMessage("null"), CodeParseError, "parse error"))
	}
	notification := len(req.ID) == 0
	if req.JSONRPC != "2.0" || req.Method == "" || !validID(req.ID) {
		if notification {
			return nil
		}
		return s.write(errorResponse(idOrNull(req.ID), CodeInvalidRequest, "invalid request"))
	}
	if notification {
		// notifications/initialized, notifications/cancelled and any other notification need no answer.
		return nil
	}
	result, rerr := s.dispatch(ctx, req)
	if rerr != nil {
		return s.write(response{JSONRPC: "2.0", ID: req.ID, Error: rerr})
	}
	return s.write(response{JSONRPC: "2.0", ID: req.ID, Result: result})
}

func (s *Server) dispatch(ctx context.Context, req request) (any, *rpcError) {
	switch req.Method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		if len(req.Params) > 0 {
			if err := json.Unmarshal(req.Params, &p); err != nil {
				return nil, &rpcError{Code: CodeInvalidParams, Message: "invalid initialize params"}
			}
		}
		version := LatestProtocolVersion
		if slices.Contains(ProtocolVersions, p.ProtocolVersion) {
			version = p.ProtocolVersion
		}
		return map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": s.info.Name, "version": s.info.Version},
			"instructions":    s.info.Instructions,
		}, nil
	case "ping":
		return struct{}{}, nil
	case "tools/list":
		return map[string]any{"tools": s.tools.List()}, nil
	case "tools/call":
		var p struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil || p.Name == "" {
			return nil, &rpcError{Code: CodeInvalidParams, Message: "invalid tools/call params"}
		}
		res, err := s.tools.Call(ctx, p.Name, p.Arguments)
		if errors.Is(err, ErrUnknownTool) {
			return nil, &rpcError{Code: CodeInvalidParams, Message: "unknown tool"}
		}
		if err != nil {
			return nil, &rpcError{Code: CodeInternalError, Message: "internal error"}
		}
		out := map[string]any{
			"content": []map[string]string{{"type": "text", "text": string(res.Text)}},
			"isError": res.IsError,
		}
		if len(res.Structured) > 0 {
			out["structuredContent"] = res.Structured
		}
		return out, nil
	}
	return nil, &rpcError{Code: CodeMethodNotFound, Message: "method not found"}
}

// validID accepts an absent id (a notification), a string, or a number. null is not a valid request id in MCP.
func validID(id json.RawMessage) bool {
	if len(id) == 0 {
		return true
	}
	switch id[0] {
	case '"':
		var s string
		return json.Unmarshal(id, &s) == nil
	case '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9':
		var n json.Number
		return json.Unmarshal(id, &n) == nil
	}
	return false
}

func idOrNull(id json.RawMessage) json.RawMessage {
	if len(id) == 0 || !validID(id) {
		return json.RawMessage("null")
	}
	return id
}

func errorResponse(id json.RawMessage, code int, msg string) response {
	return response{JSONRPC: "2.0", ID: id, Error: &rpcError{Code: code, Message: msg}}
}

func (s *Server) write(resp response) error {
	b, err := marshal(resp)
	if err != nil {
		b, _ = marshal(errorResponse(resp.ID, CodeInternalError, "internal error"))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.out.Write(b); err != nil {
		return err
	}
	return s.out.Flush()
}

// marshal encodes one message line without HTML escaping, so text content keeps its exact characters on the wire.
func marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
