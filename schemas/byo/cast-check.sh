#!/bin/sh
# Cross-checks schemas/byo/vectors.json with Foundry's cast, independently of the Go generator and internal/byo:
#   - type hashes, domain separators, struct hashes, and digests from cast keccak and cast abi-encode;
#   - pairing and proposal signatures from cast wallet sign --data over each vector's typed data, with anvil's public
#     development accounts;
#   - payload hashes from the base64-decoded payload bytes;
#   - each link from the base64url of bundleJSON;
#   - the fingerprint hash from cast abi-encode --packed, and its words from wordlist.json;
#   - each stateHash preimage rebuilt word by word with cast abi-encode from the vector's state, and its keccak256;
#   - for negative vectors, the digest a verifier rebuilds from the tampered bundle.
#
# Usage: schemas/byo/cast-check.sh            (CAST=/path/to/cast to pick a binary; needs jq)
# sign_typed passes anvil's published test phrase to cast. Its accounts protect nothing.
set -eu

cast=${CAST:-cast}
dir=$(cd "$(dirname "$0")" && pwd)
vectors=$dir/vectors.json
spec=$dir/eip712-byo.json
words=$dir/wordlist.json
failures=0
checks=0

v() { jq -r "$1" "$vectors"; }

check() { # name expected actual
    checks=$((checks + 1))
    if [ "$2" = "$3" ]; then
        printf 'ok    %s\n' "$1"
    else
        printf 'FAIL  %s\n      want %s\n      got  %s\n' "$1" "$2" "$3"
        failures=$((failures + 1))
    fi
}

typehash() { "$cast" keccak "$(jq -r ".typeStrings.$1" "$spec")"; }

th_domain=$(typehash EIP712Domain)
th_pairing=$(typehash AgentPairing)
th_proposal=$(typehash AgentProposal)
check "typeHash EIP712Domain" "$(v .typeHashes.EIP712Domain)" "$th_domain"
check "typeHash AgentPairing" "$(v .typeHashes.AgentPairing)" "$th_pairing"
check "typeHash AgentProposal" "$(v .typeHashes.AgentProposal)" "$th_proposal"

domain_separator() { # name chainId vault
    "$cast" keccak "$("$cast" abi-encode 'f(bytes32,bytes32,bytes32,uint256,address)' \
        "$th_domain" "$("$cast" keccak "$1")" "$("$cast" keccak 1)" "$2" "$3")"
}

pairing_name=$(jq -r '.domains.AgentPairing.name' "$spec")
proposal_name=$(jq -r '.domains.AgentProposal.name' "$spec")
chain=$(v .chainId)
vault=$(v .vault)
app=$(v .appBaseUrl)
check "domainSeparator AgentPairing" "$(v .domainSeparators.AgentPairing)" "$(domain_separator "$pairing_name" "$chain" "$vault")"
check "domainSeparator AgentProposal" "$(v .domainSeparators.AgentProposal)" "$(domain_separator "$proposal_name" "$chain" "$vault")"

digest() { "$cast" keccak "0x1901${1#0x}${2#0x}"; }

# pairing_digest <bundle json> prints "structHash digest" for the bundle's chainId.
pairing_digest() {
    m=$(printf '%s' "$1" | jq -c .pairing)
    f() { printf '%s' "$m" | jq -r ".$1"; }
    sh=$("$cast" keccak "$("$cast" abi-encode 'f(bytes32,address,address,address,uint64,uint64,bytes32,bytes32)' \
        "$th_pairing" "$(f vault)" "$(f operator)" "$(f reporter)" "$(f issuedAt)" "$(f expiresAt)" \
        "$(f initialProposalHash)" "$(f playbookHash)")")
    ds=$(domain_separator "$pairing_name" "$(printf '%s' "$1" | jq -r .chainId)" "$(f vault)")
    printf '%s %s\n' "$sh" "$(digest "$ds" "$sh")"
}

# proposal_digest <request json> prints "structHash digest".
proposal_digest() {
    m=$(printf '%s' "$1" | jq -c .proposal)
    f() { printf '%s' "$m" | jq -r ".$1"; }
    sh=$("$cast" keccak "$("$cast" abi-encode \
        'f(bytes32,address,address,address,uint64,uint64,uint64,bytes32,bytes32,bytes32,uint64,bytes32)' \
        "$th_proposal" "$(f vault)" "$(f operator)" "$(f proposer)" "$(f nonce)" "$(f issuedAt)" "$(f expiresAt)" \
        "$("$cast" keccak "$(f kind)")" "$(f payloadHash)" "$(f playbookHash)" "$(f basedOnBlock)" "$(f stateHash)")")
    ds=$(domain_separator "$proposal_name" "$(printf '%s' "$1" | jq -r .chainId)" "$(f vault)")
    printf '%s %s\n' "$sh" "$(digest "$ds" "$sh")"
}

anvil_index() { jq -r --arg a "$1" '.accounts[] | select(.address == $a) | .anvilIndex' "$vectors"; }

sign_typed() { # typedData-json anvil-index
    "$cast" wallet sign --data "$1" --mnemonic 'test test test test test test test test test test test junk' --mnemonic-index "$2"
}

lower() { printf '%s' "$1" | tr 'A-F' 'a-f'; }

# Hash decoded base64 bytes through hex so a trailing newline would survive.
b64_keccak() { "$cast" keccak "0x$(printf '%s' "$1" | base64 -d | od -An -v -tx1 | tr -d ' \n')"; }

b64url() { printf '%s' "$1" | base64 | tr -d '\n' | tr '+/' '-_' | tr -d '='; }

# state_preimage <case index> rebuilds the stateHash preimage from the vector's state.
state_preimage() {
    p=".cases[$1].vector.state"
    ng=$(v "$p.grants | length")
    nt=$(v "$p.tokens | length")
    na=$(v "$p.adapters | length")
    out=$("$cast" abi-encode 'f(bytes32,uint256,uint256,uint256)' "$("$cast" keccak frogfarm.byo.state.v1)" "$ng" "$nt" "$na")
    j=0
    while [ "$j" -lt "$ng" ]; do
        g() { v "$p.grants[$j].$1"; }
        w=$("$cast" abi-encode \
            'f(uint256,address,address,address,address,uint256,uint256,uint256,uint64,bool,uint32,uint32,uint64,uint32)' \
            "$(g grantId)" "$(g operator)" "$(g adapter)" "$(g tokenIn)" "$(g tokenOut)" "$(g maxAmountPerTrade)" \
            "$(g totalBudget)" "$(g spent)" "$(g expiry)" "$(g revoked)" "$(g maxExecutionsPerWindow)" \
            "$(g windowSeconds)" "$(g windowStart)" "$(g executionsInWindow)")
        out=$out${w#0x}
        j=$((j + 1))
    done
    j=0
    while [ "$j" -lt "$nt" ]; do
        k() { v "$p.tokens[$j].$1"; }
        w=$("$cast" abi-encode 'f(address,bool,bool,address,uint16,uint32)' "$(k token)" "$(k allowed)" \
            "$(k oracleCheckDisabled)" "$(k feed)" "$(k maxSpreadBps)" "$(k maxStaleness)")
        out=$out${w#0x}
        j=$((j + 1))
    done
    j=0
    while [ "$j" -lt "$na" ]; do
        w=$("$cast" abi-encode 'f(address,bool)' "$(v "$p.adapters[$j].adapter")" "$(v "$p.adapters[$j].enabled")")
        out=$out${w#0x}
        j=$((j + 1))
    done
    printf '%s\n' "$out"
}

check_state() { # name case-index
    pre=$(state_preimage "$2")
    check "$1 state preimage" "$(v ".cases[$2].vector.state.preimage")" "$pre"
    check "$1 stateHash" "$(v ".cases[$2].vector.state.stateHash")" "$("$cast" keccak "$pre")"
}

check_fingerprint() { # name case-index
    p=".cases[$2].vector.fingerprint"
    packed=$("$cast" abi-encode --packed 'f(uint256,address,address,address)' "$(v "$p.chainId")" "$(v "$p.vault")" \
        "$(v "$p.operator")" "$(v "$p.reporter")")
    h=$("$cast" keccak "$packed")
    check "$1 fingerprint hash" "$(v "$p.hash")" "$h"
    hex=${h#0x}
    ws=""
    for bi in 0 1 2 3; do
        byte=$(printf '%s' "$hex" | cut -c$((2 * bi + 1))-$((2 * bi + 2)))
        ws="$ws $(jq -r ".words[$((0x$byte))]" "$words")"
    done
    op=$(v "$p.operator")
    check "$1 fingerprint display" "$(v "$p.display")" "${ws# } · $(printf '%s' "$op" | tail -c 6)"
}

n=$(v '.cases | length')
i=0
while [ "$i" -lt "$n" ]; do
    name=$(v ".cases[$i].name")
    c=".cases[$i].vector"
    want_err=$(v "$c.expectedError // empty")
    bundle=$(v "$c.bundleJSON // empty")
    case "$name" in
    pairing-typehash)
        check "$name" "$(v "$c.typeHash")" "$th_pairing"
        ;;
    proposal-typehash)
        check "$name" "$(v "$c.typeHash")" "$th_proposal"
        ;;
    fingerprint-*)
        check_fingerprint "$name" "$i"
        ;;
    state-hash-*)
        check_state "$name" "$i"
        ;;
    pairing-*)
        set -- $(pairing_digest "$bundle")
        if [ -n "$want_err" ]; then
            want=$(v "$c.digest // empty")
            [ -n "$want" ] && check "$name rebuilt digest" "$want" "$2"
        else
            check "$name structHash" "$(v "$c.structHash")" "$1"
            check "$name digest" "$(v "$c.digest")" "$2"
            td=$(v "$c.typedData | tojson")
            op=$(v "$c.bundle.pairing.operator")
            rep=$(v "$c.bundle.pairing.reporter")
            check "$name operator signature (cast wallet sign --data)" "$(v "$c.operatorSignature.hex")" \
                "$(sign_typed "$td" "$(anvil_index "$op")")"
            check "$name reporter signature (cast wallet sign --data)" "$(v "$c.reporterSignature.hex")" \
                "$(sign_typed "$td" "$(anvil_index "$rep")")"
            b64=$(v "$c.bundle.initialProposalBase64 // empty")
            if [ -n "$b64" ]; then
                check "$name initialProposalHash" "$(v "$c.bundle.pairing.initialProposalHash")" "$(b64_keccak "$b64")"
            fi
            check "$name link" "$(v "$c.link")" "$app/agents/pair/#$(b64url "$bundle")"
            check_fingerprint "$name" "$i"
        fi
        ;;
    proposal-*)
        set -- $(proposal_digest "$bundle")
        if [ -n "$want_err" ]; then
            if [ "$want_err" = payload-hash-mismatch ]; then
                got=$(b64_keccak "$(v "$c.bundle.payloadBase64")")
                signed=$(v "$c.bundle.proposal.payloadHash")
                check "$name payload differs from the signed payloadHash" "different" \
                    "$([ "$got" != "$signed" ] && echo different || echo same)"
            fi
        else
            check "$name structHash" "$(v "$c.structHash")" "$1"
            check "$name digest" "$(v "$c.digest")" "$2"
            check "$name payloadHash" "$(v "$c.bundle.proposal.payloadHash")" "$(b64_keccak "$(v "$c.bundle.payloadBase64")")"
            sig=$(sign_typed "$(v "$c.typedData | tojson")" "$(anvil_index "$(v "$c.signer")")")
            check "$name signature (cast wallet sign --data)" "$(v "$c.signature.hex")" "$sig"
            check "$name link" "$(v "$c.link")" "$app/inbox/#$(b64url "$bundle")"
            check "$name signed stateHash" "$(v "$c.state.stateHash")" "$(v "$c.bundle.proposal.stateHash")"
            check_state "$name" "$i"
        fi
        ;;
    *)
        check "$name has a cast check" "known case" "unknown case"
        ;;
    esac
    i=$((i + 1))
done

if [ "$failures" -ne 0 ]; then
    printf '%d of %d check(s) failed\n' "$failures" "$checks"
    exit 1
fi
printf 'all %d cast checks passed\n' "$checks"
