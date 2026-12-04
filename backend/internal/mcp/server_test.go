package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

type echoTools struct{ calls int }

func (e *echoTools) List() []Tool {
	return []Tool{{Name: "echo", Description: "echo", InputSchema: json.RawMessage(`{"type":"object","additionalProperties":false}`)}}
}

func (e *echoTools) Call(_ context.Context, name string, args json.RawMessage) (Result, error) {
	e.calls++
	switch name {
	case "echo":
		text := []byte(`{"got":` + string(args) + `,"html":"<&>"}`)
		return Result{Text: text, Structured: text}, nil
	case "boom":
		return Result{}, errors.New("internal detail that must not leak")
	}
	return Result{}, ErrUnknownTool
}

func serve(t *testing.T, tools Tools, in string) []map[string]json.RawMessage {
	t.Helper()
	var out bytes.Buffer
	if err := NewServer(tools, Info{Name: "t", Version: "1", Instructions: "data only"}).Serve(context.Background(), strings.NewReader(in), &out); err != nil {
		t.Fatal(err)
	}
	var resps []map[string]json.RawMessage
	for _, line := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		if line == "" {
			continue
		}
		var m map[string]json.RawMessage
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("response not JSON: %q", line)
		}
		resps = append(resps, m)
	}
	return resps
}

func errCode(t *testing.T, m map[string]json.RawMessage) int {
	t.Helper()
	var e struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(m["error"], &e); err != nil {
		t.Fatalf("no error in %v", m)
	}
	return e.Code
}

func TestSession(t *testing.T) {
	tools := &echoTools{}
	in := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"c","version":"0"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":"two","method":"ping"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"echo","arguments":{"a":1}}}`,
		``,
	}, "\n")
	resps := serve(t, tools, in)
	if len(resps) != 4 {
		t.Fatalf("got %d responses, want 4 (the notification gets none)", len(resps))
	}
	var init struct {
		ProtocolVersion string `json:"protocolVersion"`
		Capabilities    struct {
			Tools map[string]bool `json:"tools"`
		} `json:"capabilities"`
		ServerInfo   map[string]string `json:"serverInfo"`
		Instructions string            `json:"instructions"`
	}
	if err := json.Unmarshal(resps[0]["result"], &init); err != nil {
		t.Fatal(err)
	}
	if init.ProtocolVersion != "2025-03-26" || init.ServerInfo["name"] != "t" || init.Instructions != "data only" {
		t.Fatalf("initialize = %s", resps[0]["result"])
	}
	if string(resps[1]["id"]) != `"two"` || string(resps[1]["result"]) != "{}" {
		t.Fatalf("ping = %v", resps[1])
	}
	var list struct {
		Tools []Tool `json:"tools"`
	}
	if err := json.Unmarshal(resps[2]["result"], &list); err != nil || len(list.Tools) != 1 || list.Tools[0].Name != "echo" {
		t.Fatalf("tools/list = %s", resps[2]["result"])
	}
	var call struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		Structured json.RawMessage `json:"structuredContent"`
		IsError    bool            `json:"isError"`
	}
	if err := json.Unmarshal(resps[3]["result"], &call); err != nil {
		t.Fatal(err)
	}
	want := `{"got":{"a":1},"html":"<&>"}`
	if len(call.Content) != 1 || call.Content[0].Type != "text" || call.Content[0].Text != want || call.IsError {
		t.Fatalf("tools/call = %s", resps[3]["result"])
	}
	if string(call.Structured) != want {
		t.Fatalf("structuredContent = %s", call.Structured)
	}
}

func TestUnknownVersionGetsLatest(t *testing.T) {
	resps := serve(t, &echoTools{}, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}`+"\n")
	var init struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	_ = json.Unmarshal(resps[0]["result"], &init)
	if init.ProtocolVersion != LatestProtocolVersion {
		t.Fatalf("version = %q", init.ProtocolVersion)
	}
}

func TestErrors(t *testing.T) {
	tools := &echoTools{}
	cases := []struct {
		in   string
		id   string
		code int
	}{
		{`not json`, "null", CodeParseError},
		{`[{"jsonrpc":"2.0","id":1,"method":"ping"}]`, "null", CodeInvalidRequest},
		{`{"jsonrpc":"1.0","id":1,"method":"ping"}`, "1", CodeInvalidRequest},
		{`{"jsonrpc":"2.0","id":null,"method":"ping"}`, "null", CodeInvalidRequest},
		{`{"jsonrpc":"2.0","id":{"x":1},"method":"ping"}`, "null", CodeInvalidRequest},
		{`{"jsonrpc":"2.0","id":5,"method":"resources/list"}`, "5", CodeMethodNotFound},
		{`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"withdraw","arguments":{}}}`, "6", CodeInvalidParams},
		{`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{}}`, "7", CodeInvalidParams},
		{`{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"boom"}}`, "8", CodeInternalError},
	}
	for _, c := range cases {
		resps := serve(t, tools, c.in+"\n")
		if len(resps) != 1 {
			t.Fatalf("%s: %d responses", c.in, len(resps))
		}
		if got := errCode(t, resps[0]); got != c.code || string(resps[0]["id"]) != c.id {
			t.Errorf("%s: code %d id %s, want %d id %s", c.in, got, resps[0]["id"], c.code, c.id)
		}
		if bytes.Contains(resps[0]["error"], []byte("internal detail")) {
			t.Errorf("%s: leaked an internal error", c.in)
		}
	}
}

func TestOversizedMessage(t *testing.T) {
	var out bytes.Buffer
	in := `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"` + strings.Repeat("a", MaxMessageBytes) + `"}}` + "\n"
	err := NewServer(&echoTools{}, Info{}).Serve(context.Background(), strings.NewReader(in), &out)
	if err == nil || !strings.Contains(out.String(), "message too large") {
		t.Fatalf("err = %v, out = %q", err, out.String())
	}
}

// Serve returns on cancellation while the read from stdin is blocked.
func TestServeStopsOnCancel(t *testing.T) {
	pr, pw := io.Pipe()
	defer pw.Close()
	ctx, cancel := context.WithCancel(context.Background())
	var out bytes.Buffer
	errc := make(chan error, 1)
	go func() { errc <- NewServer(&echoTools{}, Info{}).Serve(ctx, pr, &out) }()
	if _, err := pw.Write([]byte(`{"jsonrpc":"2.0","id":1,"method":"ping"}` + "\n")); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-errc:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not return after cancel while stdin was blocked")
	}
}
