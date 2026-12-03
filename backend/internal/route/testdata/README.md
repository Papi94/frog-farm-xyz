# Uniswap Trading API fixtures

These `/v1/quote` responses follow the documented Trading API response shape (`requestId`, `routing`, `quote.route` as an array of paths of pool hops). They were written for tests rather than captured with a live API key, and the numeric values are illustrative. The `token` fields of `quote.input` and `quote.output` are omitted; the orchestrator takes the tokens from the grant and checks the hop addresses instead. Replace them with captured responses when an API key is available; the parser only reads `routing`, `quote.output.amount`, and each hop's `type`, `tokenIn.address`, `tokenOut.address`, and `fee`.

| File | Routing | Expected result |
| --- | --- | --- |
| `quote-classic-v3.json` | `CLASSIC`, one v3 hop USDC to NVDAc at 0.3% | Converts to the packed v3 path |
| `quote-classic-v4.json` | `CLASSIC`, one v4 hop through the DynamicFee hook | Rejected as unsupported; static route used |
| `quote-dutch-v2.json` | `DUTCH_V2` (UniswapX) | Rejected: routing is not `CLASSIC` |
