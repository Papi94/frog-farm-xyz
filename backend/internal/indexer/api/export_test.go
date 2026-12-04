package api

import "net/http"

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

// PatternFor returns the registered pattern a request resolves to.
func (h *Handler) PatternFor(r *http.Request) string {
	_, p := h.mux.Handler(r)
	return p
}
