# Normalizes a Frog Farm agent manifest to the fields the binary and the signed manifest share, so the two can be
# compared with diff. It accepts both shapes: the signed manifest.json and the output of `frogfarm-agent manifest`.
# Only deployed chains are compared. Usage: jq -S -f manifest-compare.jq manifest.json
[.chains[] | select(.status == "live" or .status == "live-limited") | {chainId, rpcUrls, factory: (.factory | if type == "object" then .address else . end), houseOperators: (.houseOperators // []), adapters: ([.adapters[] | {name, address}] | sort_by(.address)), tokens: ((.tokens | if type == "object" then [to_entries[] | .value + {symbol: .key}] else . end) | map({symbol, address, decimals, feed}) | sort_by(.symbol))}] | sort_by(.chainId)
