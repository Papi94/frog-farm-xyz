#!/bin/sh
# Cross-checks schemas/reports/vectors.json with Foundry's cast, independently of the Go generator:
#   - type hashes, domain separators, struct hashes, and digests from cast keccak and cast abi-encode;
#   - payload hashes from the base64-decoded payload bytes, for the v1 reports, the v2 reports (reportsV2), and the
#     v2 payload negatives (negativeV2);
#   - signatures from cast wallet sign --data over each vector's typed data, with anvil's public dev accounts;
#   - for negative vectors, the rebuilt digest and the address ecrecover returns for it (cast wallet verify --no-hash,
#     or the ecrecover precompile through chisel when this cast has no --no-hash).
#
# Usage: schemas/reports/cast-check.sh            (CAST=/path/to/cast to pick a binary; needs jq)
# sign_typed passes anvil's published test phrase to cast. Its accounts protect nothing.
set -eu

cast=${CAST:-cast}
dir=$(cd "$(dirname "$0")" && pwd)
vectors=$dir/vectors.json
spec=$dir/eip712.json
failures=0

v() { jq -r "$1" "$vectors"; }

check() { # name expected actual
    if [ "$2" = "$3" ]; then
        printf 'ok    %s\n' "$1"
    else
        printf 'FAIL  %s\n      want %s\n      got  %s\n' "$1" "$2" "$3"
        failures=$((failures + 1))
    fi
}

lower() { printf '%s' "$1" | tr 'A-F' 'a-f'; }

typehash() { "$cast" keccak "$(jq -r ".typeStrings.$1" "$spec")"; }

th_domain=$(typehash EIP712Domain)
th_auth=$(typehash ReporterAuthorization)
th_report=$(typehash FarmhandReport)
check "typeHash EIP712Domain" "$(v .typeHashes.EIP712Domain)" "$th_domain"
check "typeHash ReporterAuthorization" "$(v .typeHashes.ReporterAuthorization)" "$th_auth"
check "typeHash FarmhandReport" "$(v .typeHashes.FarmhandReport)" "$th_report"

domain_separator() { # name chainId vault
    "$cast" keccak "$("$cast" abi-encode 'f(bytes32,bytes32,bytes32,uint256,address)' \
        "$th_domain" "$("$cast" keccak "$1")" "$("$cast" keccak 1)" "$2" "$3")"
}

auth_name=$(jq -r '.domains.ReporterAuthorization.name' "$spec")
report_name=$(jq -r '.domains.FarmhandReport.name' "$spec")
chain=$(v .chainId)
vault=$(v .vault)
check "domainSeparator ReporterAuthorization" "$(v .domainSeparators.ReporterAuthorization)" \
    "$(domain_separator "$auth_name" "$chain" "$vault")"
check "domainSeparator FarmhandReport" "$(v .domainSeparators.FarmhandReport)" \
    "$(domain_separator "$report_name" "$chain" "$vault")"

digest() { # domainSeparator structHash
    "$cast" keccak "0x1901${1#0x}${2#0x}"
}

# auth_digest <json authorization request> prints "structHash digest".
auth_digest() {
    m=$(printf '%s' "$1" | jq -c .authorization)
    f() { printf '%s' "$m" | jq -r ".$1"; }
    sh=$("$cast" keccak "$("$cast" abi-encode 'f(bytes32,address,uint256,address,address,uint64,uint64)' \
        "$th_auth" "$(f vault)" "$(f grantId)" "$(f operator)" "$(f reporter)" "$(f nonce)" "$(f expiresAt)")")
    ds=$(domain_separator "$auth_name" "$(printf '%s' "$1" | jq -r .chainId)" "$(f vault)")
    printf '%s %s\n' "$sh" "$(digest "$ds" "$sh")"
}

# report_digest <json report request> prints "structHash digest".
report_digest() {
    m=$(printf '%s' "$1" | jq -c .report)
    f() { printf '%s' "$m" | jq -r ".$1"; }
    sh=$("$cast" keccak "$("$cast" abi-encode 'f(bytes32,address,uint256,address,address,uint64,uint64,bytes32,bytes32)' \
        "$th_report" "$(f vault)" "$(f grantId)" "$(f operator)" "$(f reporter)" "$(f sequence)" "$(f issuedAt)" \
        "$("$cast" keccak "$(f kind)")" "$(f payloadHash)")")
    ds=$(domain_separator "$report_name" "$(printf '%s' "$1" | jq -r .chainId)" "$(f vault)")
    printf '%s %s\n' "$sh" "$(digest "$ds" "$sh")"
}

anvil_index() { # address
    jq -r --arg a "$1" '.accounts[] | select(.address == $a) | .anvilIndex' "$vectors"
}

sign_typed() { # typedData-json anvil-index
    "$cast" wallet sign --data "$1" --mnemonic 'test test test test test test test test test test test junk' --mnemonic-index "$2"
}

n=$(v '.authorizations | length')
i=0
while [ "$i" -lt "$n" ]; do
    name=$(v ".authorizations[$i].name")
    req=$(v ".authorizations[$i].request | tojson")
    set -- $(auth_digest "$req")
    check "$name structHash" "$(v ".authorizations[$i].structHash")" "$1"
    check "$name digest" "$(v ".authorizations[$i].digest")" "$2"
    sig=$(sign_typed "$(v ".authorizations[$i].typedData | tojson")" "$(anvil_index "$(v ".authorizations[$i].signer")")")
    check "$name signature (cast wallet sign --data)" "$(v ".authorizations[$i].signature.hex")" "$sig"
    i=$((i + 1))
done

# check_reports <list>: payload hash, struct hash, digest, and signature of every signed report in .<list>.
check_reports() {
    n=$(v ".$1 | length")
    i=0
    while [ "$i" -lt "$n" ]; do
        name=$(v ".$1[$i].name")
        # Hash the decoded bytes through hex: command substitution would drop the hold payload's trailing newline.
        payload_hex=0x$(v ".$1[$i].payloadBase64" | base64 -d | od -An -v -tx1 | tr -d ' \n')
        check "$name payloadHash" "$(v ".$1[$i].payloadHash")" "$("$cast" keccak "$payload_hex")"
        req=$(v ".$1[$i].request | tojson")
        set -- "$1" $(report_digest "$req")
        check "$name structHash" "$(v ".$1[$i].structHash")" "$2"
        check "$name digest" "$(v ".$1[$i].digest")" "$3"
        sig=$(sign_typed "$(v ".$1[$i].typedData | tojson")" "$(anvil_index "$(v ".$1[$i].signer")")")
        check "$name signature (cast wallet sign --data)" "$(v ".$1[$i].signature.hex")" "$sig"
        i=$((i + 1))
    done
}

check_reports reports
# Payload v2 reports, and the v2 payload negatives: those are signed correctly, so every hash and signature must
# match; only their payloads break a v2 rule, which the Go and TS payload checkers test.
check_reports reportsV2
check_reports negativeV2

# ecrecover <digest> <signature> <expected> prints the address plain ecrecover returns (no low-s check, v 27 or 28).
# Where this cast has wallet verify --no-hash, it prints <expected> if that verifies. Otherwise it calls the EVM's
# ecrecover precompile through chisel,
# which runs locally (CHISEL=/path/to/chisel; by default the chisel next to cast).
ecrecover() {
    if "$cast" wallet verify --help 2>/dev/null | grep -q -- '--no-hash'; then
        if "$cast" wallet verify --address "$3" --no-hash "$1" "$2" >/dev/null 2>&1; then
            printf '%s' "$3"
        else
            printf '(cast wallet verify failed)'
        fi
        return
    fi
    chisel=${CHISEL:-$(dirname "$(command -v "$cast")")/chisel}
    s=${2#0x}
    r=$(printf '%s' "$s" | cut -c1-64)
    ss=$(printf '%s' "$s" | cut -c65-128)
    vv=$(printf '%d' "0x$(printf '%s' "$s" | cut -c129-130)")
    "$chisel" eval "ecrecover(bytes32($1), $vv, bytes32(0x$r), bytes32(0x$ss))" 2>/dev/null |
        sed -n 's/.*Data: \(0x[0-9a-fA-F]*\).*/\1/p'
}

n=$(v '.negative | length')
i=0
while [ "$i" -lt "$n" ]; do
    name=$(v ".negative[$i].name")
    want=$(v ".negative[$i].digest // empty")
    if [ -n "$want" ]; then
        if [ "$(v ".negative[$i].reportRequest // empty | tojson")" != "" ] &&
           [ "$(v ".negative[$i].authorizationRequest // empty")" = "" ]; then
            req=$(v ".negative[$i].reportRequest | tojson")
            set -- $(report_digest "$req")
            sig=$(printf '%s' "$req" | jq -r .signature)
        else
            req=$(v ".negative[$i].authorizationRequest | tojson")
            set -- $(auth_digest "$req")
            sig=$(printf '%s' "$req" | jq -r .signature)
        fi
        check "$name digest" "$want" "$2"
        rec=$(v ".negative[$i].recovered // empty")
        if [ -n "$rec" ]; then
            check "$name ecrecover" "$(lower "$rec")" "$(lower "$(ecrecover "$2" "$sig" "$rec")")"
        fi
    fi
    i=$((i + 1))
done

if [ "$failures" -ne 0 ]; then
    printf '%d check(s) failed\n' "$failures"
    exit 1
fi
printf 'all cast checks passed\n'
