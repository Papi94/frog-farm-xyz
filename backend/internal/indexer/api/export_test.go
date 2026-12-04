package api

import "net/http"

// HandleForTest registers an extra route, such as PR #67's proposals list, so the gate tests can cover it before it
// lands on main.
func (h *Handler) HandleForTest(pattern string, fn http.HandlerFunc) { h.mux.HandleFunc(pattern, fn) }

// GatedPatterns and AgentReadable expose the gate tables to the tests.
func GatedPatterns() map[string][]string {
	out := map[string][]string{}
	for g, routes := range gateRoutes {
		for p := range routes {
			out[g] = append(out[g], p)
		}
	}
	return out
}

func AgentReadable() []string { return agentReadable }

// Patterns lists the registered patterns a request path resolves to.
func (h *Handler) PatternFor(r *http.Request) string {
	_, p := h.mux.Handler(r)
	return p
}
