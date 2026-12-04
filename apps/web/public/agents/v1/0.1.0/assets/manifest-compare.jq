# Normalizes a Frog Farm agent manifest to the fields the binary and the signed manifest share, so the two can be
# compared with diff. It accepts both shapes: the signed manifest.json and the output of `frogfarm-agent manifest`,
# with chains, tokens and factory as objects or arrays and addresses in any case. Addresses and feeds are lowercased
# and lists sorted on the lowercased value. Only deployed chains are compared, and a manifest with none is an error.
# Usage: jq -S -f manifest-compare.jq manifest.json
def lc: if type == "string" then ascii_downcase else . end;
def addr: if type == "object" then .address else . end | lc;
[ (.chains // {}) | if type == "object" then .[] else .[] end
  | select(.status == "live" or .status == "live-limited")
  | {
      chainId,
      rpcUrls,
      appBaseUrl,
      appBaseUrls,
      factory: (.factory | addr),
      houseOperators: ((.houseOperators // []) | map(lc) | sort),
      adapters: ((.adapters // []) | map({name, address: (.address | lc)}) | sort_by(.address)),
      tokens: ((.tokens // []) | if type == "object" then [to_entries[] | .value + {symbol: .key}] else . end
        | map({symbol, address: (.address | lc), decimals, feed: (.feed | lc)}) | sort_by(.address))
    } ]
| sort_by(.chainId)
| if length == 0 then error("manifest-compare: no deployed chains") else . end
