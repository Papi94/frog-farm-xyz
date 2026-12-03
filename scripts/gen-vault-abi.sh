#!/bin/sh
# Regenerates the FrogVault ABI embedded in the Go orchestrator from the Foundry build output.
# Usage: ./scripts/gen-vault-abi.sh            (builds, then writes the ABI)
#        ./scripts/gen-vault-abi.sh --check    (fails if the embedded ABI is out of date)
set -eu

root=$(git rev-parse --show-toplevel)
artifact="$root/contracts/out/FrogVault.sol/FrogVault.json"
target="$root/backend/internal/vault/abi/FrogVault.abi.json"

command -v jq >/dev/null 2>&1 || {
	echo "gen-vault-abi: jq is required" >&2
	exit 1
}

tmp=$(mktemp)
log=$(mktemp)
trap 'rm -f "$tmp" "$log"' EXIT

if ! (cd "$root/contracts" && forge build --skip test --skip script) >"$log" 2>&1; then
	cat "$log" >&2
	exit 1
fi

jq --sort-keys '.abi' "$artifact" >"$tmp"

if [ "${1:-}" = "--check" ]; then
	if ! cmp -s "$tmp" "$target"; then
		echo "gen-vault-abi: $target is out of date; run ./scripts/gen-vault-abi.sh" >&2
		exit 1
	fi
	echo "gen-vault-abi: embedded ABI is up to date"
	exit 0
fi

mkdir -p "$(dirname "$target")"
cp "$tmp" "$target"
echo "gen-vault-abi: wrote backend/internal/vault/abi/FrogVault.abi.json"
