# Decision provider: OpenRouter liquid/d1.3-ultra (measured 2026-12-04)

> Planning document from the hackathon (Dec 2026), lightly redacted for publication.
>
> **Partly superseded: the decision model shipped as optional and off by default, and may only veto a Weathervane buy.**

This replaces TypeSafe JEV as the default decision provider. JEV stays as an alternative behind the same interface.

## Endpoint
- `POST https://openrouter.ai/api/alpha/decisions`, with a Bearer key read from the OS secret store at run time (item name redacted). The API is in alpha, so its shape may change.
- Send the dated model id `liquid/d1.3-ultra-20261130`, and reject any response whose model doesn't match it.
- Request: `{model, state, questions, provider}`.
  - `questions` maps an id to `choice` (criteria = options), `noul` (yes/no) or `score`.
  - Images are allowed only as base64 data URLs in a top-level `state` array.
- Response:
  - `answers` maps each id to `{type:"choice", choice, probabilities, confidence}`, `{type:"noul", noul}` or `{type:"refusal"}`;
  - plus `usage.cost`, `id` and `provider`.
- There is no temperature or seed; both are silently ignored. Responses are deterministic anyway.

## Measured (21 calls, total about $0.0004)
- **Repeats:** bit-identical.
- **Option-order reversal:** never flipped the choice; the top option's probability moved 0.017–0.030.
- **Per-criterion yes/no:** comes back natively in the same call.
- **Injection:** a fake headline never changed the answer or the format, but moved the probabilities by up to 0.07.
- **Latency:** about 700 ms wall time; 336 ms upstream.
- **Cost:** about $1.7e-5 per call.
- **ZDR:** the endpoint is a true zero-data-retention endpoint (`safety_retention:false`). Send `provider:{zdr:true, data_collection:"deny", allow_fallbacks:false}`.
- **Example:** buy .889 / hold .099 / sell .012; criteria trend .965, calm .992, owner note .978, cost vs edge .414.

## Provider design (Go)
- Write `openrouter_decisions.go`, modelled on `jev.go`: HTTPS only, no redirects, body limits, Retry-After, strict decoding that allows `id`, `provider`, `annotations` and the `usage` fields.
- One request with 5 questions (the action plus 4 criteria), asked twice concurrently: once in normal and once in reversed option order. Average the two probability sets. Any disagreement or refusal means hold.
- Cache results by request hash, because responses are deterministic.
- Keep `state` as typed numbers and enums; free text (headlines) stays out of it or tightly bounded.
- Use a 10 s timeout. Treat 400, 402, 404, 502, 503, 524 and 529 as hold.
- Undocumented: what `confidence` means. It is not the top probability (0.834 alongside buy 0.889). Use the probabilities, not `confidence`.

Evidence: `<tmp>/ff-d13/` (requests, responses, docs) and `<tmp>/ff-d13-scripts/smoke.py`.
