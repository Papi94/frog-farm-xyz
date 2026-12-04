#!/bin/sh
# Regenerates the contract ABIs embedded in the Go orchestrator from the Foundry build output: FrogVault, and the
# GuardedUniswapV3Adapter whose reverts bubble up through FrogVault.execute.
# Usage: ./scripts/gen-vault-abi.sh            (builds, then writes the ABIs)
#        ./scripts/gen-vault-abi.sh --check    (fails if an embedded ABI is out of date)
set -eu

root=$(git rev-parse --show-toplevel)
contracts="FrogVault.sol/FrogVault GuardedUniswapV3Adapter.sol/GuardedUniswapV3Adapter"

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

stale=0
for c in $contracts; do
	name=${c#*/}
	artifact="$root/contracts/out/$c.json"
	target="$root/backend/internal/vault/abi/$name.abi.json"
	jq --sort-keys '.abi' "$artifact" >"$tmp"
	if [ "${1:-}" = "--check" ]; then
		if ! cmp -s "$tmp" "$target"; then
			echo "gen-vault-abi: $target is out of date; run ./scripts/gen-vault-abi.sh" >&2
			stale=1
		fi
		continue
	fi
	mkdir -p "$(dirname "$target")"
	cp "$tmp" "$target"
	echo "gen-vault-abi: wrote backend/internal/vault/abi/$name.abi.json"
done

if [ "${1:-}" = "--check" ]; then
	[ "$stale" -eq 0 ] || exit 1
	echo "gen-vault-abi: embedded ABIs are up to date"
fi
