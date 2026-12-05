#!/bin/sh
# Generates the bring-your-own agent release manifest served from the web app's static site:
#
#   apps/web/public/agents/v1/manifest.json        chains, contracts, RPCs, skill file hashes, the frogfarm-agent pin
#   apps/web/public/agents/v1/<version>/SHA256SUMS  sha256sum -c file for every skill file
#   apps/web/public/agents/v1/manifest.json.sig     detached SSH signature, only with --sign
#
# Chain data comes from deploy/chains.json. A contract is pinned only when a deploy record under deploy/records shows
# its creation transaction with status 0x1 at that address; the script stops if a record contradicts chains.json.
#
# The default output is UNSIGNED: manifest.json says "signatureStatus": "UNSIGNED" and any old .sig is removed.
# --sign signs with the testnet-only release key held in the macOS Keychain under the service name
# frogfarm-agent-release-testnet. The script reads the key from the Keychain through a pipe into a mode 0600 file in
# a private temporary directory, signs, and deletes the directory on exit. The key never appears in argv, the
# environment, or output. The owner creates the key once, in their own terminal (never an agent):
#
#   ( umask 077; d=$(mktemp -d) && ssh-keygen -q -t ed25519 -N '' -C frogfarm-agent-release-testnet -f "$d/k" &&
#     printf 'add-generic-password -U -a frogfarm -s frogfarm-agent-release-testnet -w %s\n' "$(base64 < "$d/k" | tr -d '\n')" |
#     security -i && ssh-keygen -lf "$d/k.pub"; rm -rf "$d" )
#
# It stores the base64 of an unencrypted OpenSSH ed25519 key as the Keychain item's password, through stdin, and
# prints only the public key fingerprint. --sign then writes release-key-testnet.pub and allowed_signers next to the
# manifest. The key is for testnet releases only; mainnet needs a hardware-held key.
#
# Usage, from anywhere in the repository:
#   scripts/agent-manifest.sh                          write an UNSIGNED manifest and SHA256SUMS
#   scripts/agent-manifest.sh --commit <sha> --build   also pin frogfarm-agent at <sha> and the sha256 of a
#                                                      reproducible build for each platform (needs git and Go)
#   scripts/agent-manifest.sh --commit <sha> --build --sign   the release command
#   --archive                                          also publishes the build inputs of frogfarm-agent at <sha>
#                                                      under agents/v1/src/. While the repository is private this
#                                                      makes source public, so add it only with the owner's approval,
#                                                      or by default once the repository is public. A later run
#                                                      without it never deletes a published archive.
#   scripts/agent-manifest.sh --check                  fail if manifest.json or SHA256SUMS is out of date
#
# Options: --version <skill version> (0.1.0), --app-url (the origin links use; must be one of --app-urls),
#          --app-urls '<origin> <origin>' (every origin the binary pins), --read-api-url, --ingest-url,
#          --base-sepolia-ingest-url, --mirror-url,
#          --house-operator <address> (repeatable; default: the operator of the 296 demo record).
set -eu

root=$(git rev-parse --show-toplevel)
version=0.1.0
commit=
build=0
archive=0
sign=0
check=0
# Links open frogfarm.xyz by default; the Pages preview stays pinned second. Both match frogfarm-agent's manifest.go.
app_url=https://frogfarm.xyz
app_urls='https://frogfarm.xyz https://ui-game-preview.frogfarm.pages.dev'
read_api=https://indexer-hedera.frogfarm.xyz
ingest=https://ingest-hedera.frogfarm.xyz
mirror=https://testnet.mirrornode.hedera.com
base_sepolia_read_api=https://indexer-base.frogfarm.xyz
base_sepolia_ingest=https://ingest-base.frogfarm.xyz
house=
key_service=frogfarm-agent-release-testnet
namespace=frogfarm-agent-manifest
repository=https://github.com/Papi94/frog-farm-xyz

die() {
	echo "agent-manifest: $*" >&2
	exit 1
}

while [ $# -gt 0 ]; do
	case $1 in
	--version) version=$2; shift 2 ;;
	--commit) commit=$2; shift 2 ;;
	--build) build=1; shift ;;
	--sign) sign=1; shift ;;
	--archive) archive=1; shift ;;
	--check) check=1; shift ;;
	--app-url) app_url=$2; shift 2 ;;
	--app-urls) app_urls=$2; shift 2 ;;
	--read-api-url) read_api=$2; shift 2 ;;
	--ingest-url) ingest=$2; shift 2 ;;
	--base-sepolia-ingest-url) base_sepolia_ingest=$2; shift 2 ;;
	--mirror-url) mirror=$2; shift 2 ;;
	--house-operator) house="$house $2"; shift 2 ;;
	-h | --help) sed -n '2,38p' "$0"; exit 0 ;;
	*) die "unknown option $1" ;;
	esac
done

command -v jq >/dev/null 2>&1 || die "jq is required"
case " $app_urls " in *" $app_url "*) ;; *) die "--app-url $app_url is not one of --app-urls" ;; esac
if command -v sha256sum >/dev/null 2>&1; then
	sha256() { sha256sum "$@"; }
else
	sha256() { shasum -a 256 "$@"; }
fi

out=$root/apps/web/public/agents/v1
skill=$out/$version
[ -f "$skill/SKILL.md" ] || die "$skill/SKILL.md is missing"
case $version in *[!0-9.]* | "") die "bad version $version" ;; esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

# --- Assets derived from the repository -----------------------------------------------------------------------
# assets/eip712-all.json joins the report and BYO EIP-712 specs; assets/FrogVault.abi.json is the vault ABI without
# owner-only functions. They are regenerated here so they never drift from their sources.
mkdir -p "$tmp/assets"
jq -n --indent 2 --slurpfile b "$root/schemas/byo/eip712-byo.json" --slurpfile r "$root/schemas/reports/eip712.json" '{
 specVersion: "1",
 description: "Every EIP-712 domain and type a Frog Farm agent signs. The owner signs none of them. Each domain has version 1, the vault chain ID, and verifyingContract equal to the vault. Field order is significant. Sources: schemas/reports/eip712.json and schemas/byo/eip712-byo.json at the pinned commit.",
 domains: ([$r[0].domains, $b[0].domains] | add | map_values({name, version})),
 types: ([$r[0].types, $b[0].types] | add),
 typeStrings: ([$r[0].typeStrings, $b[0].typeStrings] | add),
 signers: {ReporterAuthorization: "operator", FarmhandReport: "reporter", AgentPairing: "operator and reporter, the same digest", AgentProposal: "operator, or a reporter the operator authorized"}
}' >"$tmp/assets/eip712-all.json"
jq --indent 2 '[.[] | select((.type == "function" and (.name as $n | ["execute", "executionsRemaining", "getGrant", "getToken",
  "isAdapterEnabled", "isRouteAllowed", "nextGrantId", "owner", "priceFloor", "MAX_TOKEN_SPREAD_BPS"] | index($n)))
  or .type == "error"
  or (.type == "event" and (.name as $n | ["Executed", "GrantCreated", "GrantRevoked", "GrantRateLimitSet"] | index($n))))]' \
	"$root/backend/internal/vault/abi/FrogVault.abi.json" >"$tmp/assets/FrogVault.abi.json"
jq -n --indent 2 --slurpfile h "$root/schemas/reports/payloads/hold.v2.schema.json" \
	--slurpfile d "$root/schemas/reports/payloads/decision.v2.schema.json" \
	--slurpfile e "$root/schemas/reports/payloads/execution-context.v2.schema.json" '{
 "$schema": "https://json-schema.org/draft/2020-12/schema",
 "$id": "urn:frog-farm:skill:report-payloads:v2",
 title: "Frog Farm report payloads, version 2",
 description: "The three report v2 payload schemas, unchanged from schemas/reports/payloads at the pinned commit. Validate a hold payload against $defs[\"hold.v2\"], a decision against $defs[\"decision.v2\"], and an execution context against $defs[\"execution-context.v2\"]. Each keeps its own $id.",
 "$defs": {"hold.v2": $h[0], "decision.v2": $d[0], "execution-context.v2": $e[0]}
}' >"$tmp/assets/report-payloads.v2.schema.json"
for a in eip712-all.json FrogVault.abi.json report-payloads.v2.schema.json; do
	if ! cmp -s "$tmp/assets/$a" "$skill/assets/$a"; then
		[ "$check" = 1 ] && die "$skill/assets/$a is out of date; run scripts/agent-manifest.sh"
		mkdir -p "$skill/assets"
		cp "$tmp/assets/$a" "$skill/assets/$a"
		echo "agent-manifest: refreshed assets/$a" >&2
	fi
done

# --- Skill rules ------------------------------------------------------------------------------------------------
# SKILL.md stays under 300 lines with no allowed-tools and no scripts; SKILL.md and AGENTS.md carry the never-do list
# of references/never-do.md, which quotes the BYO spec section 4, verbatim and the no-liability notice word for word; prose outside code has no parentheses,
# no em or en dashes, and no "AI".
# compare_selftest checks assets/manifest-compare.jq against the manifest it ships with: the same data in the binary's
# other shape, with mixed-case addresses, must compare equal; a changed feed, adapter, token or origin must not; and a
# manifest with no deployed chains must fail.
compare_selftest() { # manifest.json
	cmpjq=$skill/assets/manifest-compare.jq
	jq -S -f "$cmpjq" "$1" >"$tmp/cmp-a.json" || die "manifest-compare.jq rejects the manifest"
	alt='def mix: if type == "string" and test("^0x[0-9a-f]{40}$") then "0x" + (.[2:] | ascii_upcase) else . end;
		walk(mix) | .chains |= [.[] | .factory |= (if type == "object" then .address else . end)
		| .tokens |= (if type == "object" then [to_entries[] | .value + {symbol: .key}] else . end)]'
	jq "$alt" "$1" | jq -S -f "$cmpjq" >"$tmp/cmp-b.json"
	cmp -s "$tmp/cmp-a.json" "$tmp/cmp-b.json" || die "manifest-compare.jq: the binary shape with mixed-case addresses differs"
	for t in '.chains["296"].tokens.tUSDC.feed = "0x0000000000000000000000000000000000000001"' \
		'.chains["296"].adapters[0].address = "0x0000000000000000000000000000000000000002"' \
		'.chains["296"].tokens.tWBTC.address = "0x0000000000000000000000000000000000000003"' \
		'.chains["296"].appBaseUrls |= . + ["https://evil.example"]' \
		'.chains["84532"].appBaseUrl = "https://evil.example"' \
		'.chains["296"].houseOperators |= . + ["0x0000000000000000000000000000000000000004"]'; do
		jq "$t" "$1" | jq -S -f "$cmpjq" >"$tmp/cmp-c.json"
		! cmp -s "$tmp/cmp-a.json" "$tmp/cmp-c.json" || die "manifest-compare.jq misses a change: $t"
	done
	if echo '{"chains":{}}' | jq -f "$cmpjq" >/dev/null 2>&1; then die "manifest-compare.jq accepts a manifest with no chains"; fi
}

lint() {
	n=$(wc -l <"$skill/SKILL.md")
	[ "$n" -lt 300 ] || die "SKILL.md has $n lines; the limit is 299"
	awk 'NR == 1 && $0 != "---" { exit 1 } NR > 1 && $0 == "---" { exit 0 }' "$skill/SKILL.md" || die "SKILL.md has no frontmatter"
	awk 'NR > 1 && $0 == "---" { exit } /^allowed-tools:/ { bad = 1 } END { exit bad }' "$skill/SKILL.md" ||
		die "SKILL.md frontmatter has allowed-tools"
	[ ! -e "$skill/scripts" ] || die "the skill must not ship a scripts directory"
	# references/never-do.md quotes the spec's list; SKILL.md and AGENTS.md must repeat its bullets exactly.
	[ -f "$skill/references/never-do.md" ] || die "references/never-do.md is missing"
	grep '^- ' "$skill/references/never-do.md" >"$tmp/never-do"
	[ "$(wc -l <"$tmp/never-do")" -eq 9 ] || die "references/never-do.md must list the 9 never-do items"
	notice='> Frog Farm does not create, see, store, back up, or recover your agent'"'"'s keys or wallets. You choose, create, and secure them, and you are responsible for them. Permissions limit what your agent can do with your vault. They do not protect the agent'"'"'s own wallet, its gas, or anything else that wallet holds. Frog Farm accepts no liability for losses caused by a wallet, key, signer, or agent you bring. Use a new, dedicated, low-balance address, never your owner wallet, and start on testnet.'
	for f in SKILL.md AGENTS.md; do
		[ -f "$skill/$f" ] || die "$f is missing"
		awk '/^## 1\. Never do/ { on = 1; next } on && /^- / { print } on && /^$/ && seen { exit } on && /^- / { seen = 1 }' \
			"$skill/$f" >"$tmp/got-never"
		cmp -s "$tmp/never-do" "$tmp/got-never" || die "$f: the never-do list is not verbatim"
		grep -qxF "$notice" "$skill/$f" || die "$f: the no-liability notice is not word for word"
	done
	grep -qxF "$notice" "$skill/references/wallet-safety.md" || die "wallet-safety.md: the notice is not word for word"
	for f in $(cd "$skill" && find . -name '*.md' | LC_ALL=C sort) ../../../llms.txt; do
		awk -v f="$f" '
			/^```/ { code = !code; next }
			code { next }
			/^<!--/ { cmt = 1 } cmt { if (/-->/) cmt = 0; next }
			{
				t = $0
				gsub(/`[^`]*`/, "", t)
				gsub(/\]\([^)]*\)/, "]", t)
				if (t ~ /[()]/ || t ~ /(^|[^A-Za-z])AI([^A-Za-z]|$)/ || t ~ /\xe2\x80\x94|\xe2\x80\x93/) {
					printf "agent-manifest: %s:%d: parentheses, a dash, or AI in prose\n", f, NR > "/dev/stderr"; bad = 1
				}
			}
			END { exit bad }' "$skill/$f" || die "copy rules failed"
	done
}
lint

# --- Skill files and SHA256SUMS --------------------------------------------------------------------------------
(cd "$skill" && find . -type f ! -name SHA256SUMS ! -name '.*' | sed 's|^\./||' | LC_ALL=C sort >"$tmp/files")
[ -s "$tmp/files" ] || die "no skill files in $skill"
(cd "$skill" && while IFS= read -r f; do sha256 "$f"; done <"$tmp/files") >"$tmp/SHA256SUMS"
jq -Rn '[inputs | capture("^(?<h>[0-9a-f]{64})  (?<f>.+)$") | {key: .f, value: .h}] | from_entries' \
	<"$tmp/SHA256SUMS" >"$tmp/files.json"

# --- The frogfarm-agent pin ---------------------------------------------------------------------------------------
# The Go toolchain is the one the pinned commit's go.mod names, exactly: the manifest's build command and --build
# both set GOTOOLCHAIN to it, so a user following the skill gets the same bytes.
gomod() { if [ -n "$commit" ]; then git -C "$root" show "$commit:backend/go.mod"; else cat "$root/backend/go.mod"; fi; }
platforms="darwin/arm64 darwin/amd64 linux/amd64 linux/arm64"
echo '{}' >"$tmp/sha.json"
if [ "$check" = 1 ]; then
	[ -f "$out/manifest.json" ] || die "--check: $out/manifest.json does not exist"
	commit=$(jq -r '.binary.source.commit // empty' "$out/manifest.json")
	jq '.binary.sha256' "$out/manifest.json" >"$tmp/sha.json"
elif [ -n "$commit" ]; then
	commit=$(git -C "$root" rev-parse --verify "$commit^{commit}") || die "unknown commit"
	git -C "$root" cat-file -e "$commit:backend/cmd/frogfarm-agent" 2>/dev/null ||
		die "backend/cmd/frogfarm-agent does not exist at $commit"
elif [ "$build" = 1 ]; then
	die "--build needs --commit"
fi
toolchain=$(gomod | sed -n 's/^toolchain //p')
[ -n "$toolchain" ] || toolchain=go$(gomod | sed -n 's/^go //p')
case $toolchain in go[0-9]*.[0-9]*) ;; *) die "cannot read the Go toolchain from backend/go.mod" ;; esac
build_cmd="GOTOOLCHAIN=$toolchain CGO_ENABLED=0 GOOS=<os> GOARCH=<arch> go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o frogfarm-agent ./cmd/frogfarm-agent"
if [ "$check" = 0 ] && [ -n "$commit" ]; then
	if [ "$build" = 1 ]; then
		mkdir "$tmp/src"
		git -C "$root" archive "$commit" backend | tar -x -C "$tmp/src"
		for p in $platforms; do
			os=${p%/*}
			arch=${p#*/}
			(cd "$tmp/src/backend" && env -u GOFLAGS CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" GOTOOLCHAIN="$toolchain" \
				go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o "$tmp/bin-$os-$arch" ./cmd/frogfarm-agent) ||
				die "build failed for $p"
			h=$(sha256 "$tmp/bin-$os-$arch" | cut -d' ' -f1)
			jq --arg k "$os-$arch" --arg v "$h" '. + {($k): $v}' "$tmp/sha.json" >"$tmp/sha2.json"
			mv "$tmp/sha2.json" "$tmp/sha.json"
			echo "agent-manifest: frogfarm-agent $os-$arch sha256 $h" >&2
		done
	fi
fi

# --- Source archive ------------------------------------------------------------------------------------------------
# A fallback for agents that cannot clone the private repository. Publishing source needs the owner's approval while
# the repository is private, so it happens only with --archive. The archive holds the build inputs of
# ./cmd/frogfarm-agent and nothing else: backend/go.mod, backend/go.sum, and the Go, assembly and embedded files of
# every package in this module that `go list -deps` names for the four release platforms. It is `git archive` of those
# paths at the pinned commit, and the manifest lists them. A run without --archive never deletes a published archive;
# it keeps the manifest entry when the archive is for the same commit.

# build_inputs <commit> writes the sorted repository paths of the build inputs to $tmp/inputs.
build_inputs() {
	rm -rf "$tmp/in"
	mkdir "$tmp/in"
	git -C "$root" archive "$1" backend | tar -x -C "$tmp/in"
	moddir=$(cd "$tmp/in/backend" && GOTOOLCHAIN="$toolchain" go list -m -f '{{.Dir}}')
	: >"$tmp/inputs.raw"
	for p in $platforms; do
		(cd "$tmp/in/backend" && GOOS=${p%/*} GOARCH=${p#*/} CGO_ENABLED=0 GOTOOLCHAIN="$toolchain" go list -deps \
			-f '{{if and .Module .Module.Main}}{{$d := .Dir}}{{range .GoFiles}}{{$d}}/{{.}}
{{end}}{{range .SFiles}}{{$d}}/{{.}}
{{end}}{{range .HFiles}}{{$d}}/{{.}}
{{end}}{{range .EmbedFiles}}{{$d}}/{{.}}
{{end}}{{end}}' ./cmd/frogfarm-agent) >>"$tmp/inputs.raw" || die "go list failed for $p"
	done
	{
		echo backend/go.mod
		echo backend/go.sum
		sed -n "s|^$moddir/|backend/|p" "$tmp/inputs.raw"
	} | LC_ALL=C sort -u >"$tmp/inputs"
	[ "$(grep -c . "$tmp/inputs")" -gt 2 ] || die "go list found no build inputs"
	while IFS= read -r input; do
		git -C "$root" cat-file -e "$1:$input" 2>/dev/null || die "build input $input is not tracked at $1"
	done <"$tmp/inputs"
}

# tree_sums <dir> prints "sha256  path" for every file under dir, sorted, so archives compare by content.
tree_sums() { (cd "$1" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r file; do sha256 "$file"; done); }

archive_url=
archive_sha=
echo '[]' >"$tmp/archive-files.json"
prev_commit=$(jq -r '.binary.source.commit // empty' "$out/manifest.json" 2>/dev/null || true)
prev_url=$(jq -r '.binary.source.archive.url // empty' "$out/manifest.json" 2>/dev/null || true)
if [ "$check" = 1 ]; then
	archive_url=$prev_url
	if [ -n "$archive_url" ]; then
		archive_sha=$(jq -r '.binary.source.archive.sha256' "$out/manifest.json")
		jq '.binary.source.archive.files' "$out/manifest.json" >"$tmp/archive-files.json"
		pubfile=$root/apps/web/public$archive_url
		[ -f "$pubfile" ] || die "--check: $pubfile is missing"
		[ "$(sha256 "$pubfile" | cut -d' ' -f1)" = "$archive_sha" ] || die "--check: $pubfile does not match archive.sha256"
		build_inputs "$commit"
		jq -r '.[]' "$tmp/archive-files.json" | cmp -s - "$tmp/inputs" ||
			die "--check: archive.files differs from the build inputs at $commit"
		mkdir "$tmp/pub" "$tmp/ref"
		tar -xzf "$pubfile" -C "$tmp/pub"
		git -C "$root" archive --format=tar "$commit" -- $(cat "$tmp/inputs") | tar -x -C "$tmp/ref"
		[ "$(tree_sums "$tmp/pub")" = "$(tree_sums "$tmp/ref")" ] ||
			die "--check: $pubfile does not hold exactly the build inputs at $commit"
	fi
elif [ "$archive" = 1 ]; then
	[ -n "$commit" ] || die "--archive needs --commit"
	build_inputs "$commit"
	mkdir -p "$out/src"
	archive_url=/agents/v1/src/frogfarm-agent-src-$commit.tar.gz
	git -C "$root" archive --format=tar.gz "$commit" -- $(cat "$tmp/inputs") >"$root/apps/web/public$archive_url"
	archive_sha=$(sha256 "$root/apps/web/public$archive_url" | cut -d' ' -f1)
	jq -R . "$tmp/inputs" | jq -s . >"$tmp/archive-files.json"
	echo "agent-manifest: source archive $archive_url, $(grep -c . "$tmp/inputs") files, sha256 $archive_sha" >&2
elif [ -n "$commit" ] && [ "$commit" = "$prev_commit" ] && [ -n "$prev_url" ] && [ -f "$root/apps/web/public$prev_url" ]; then
	archive_url=$prev_url
	archive_sha=$(jq -r '.binary.source.archive.sha256' "$out/manifest.json")
	jq '.binary.source.archive.files' "$out/manifest.json" >"$tmp/archive-files.json"
	echo "agent-manifest: keeping the published archive for $commit" >&2
fi

# --- Deploy records ---------------------------------------------------------------------------------------------
for chain in 296 84532; do
	for f in "$root"/deploy/records/$chain/*.json; do
		[ -f "$f" ] || continue
		jq -c --arg p "deploy/records/$chain/$(basename "$f")" '{path: $p, data: .}' "$f"
	done | jq -s . >"$tmp/records-$chain.json"
done

if [ -z "$house" ]; then
	house=$(jq -r '[.[].data | select(.operator != null) | .operator] | first // empty' "$tmp/records-296.json")
fi
printf '%s\n' $house | jq -R 'select(. != "")' | jq -s . >"$tmp/house.json"

# --- Manifest -----------------------------------------------------------------------------------------------------
jq -n --sort-keys \
	--slurpfile chains "$root/deploy/chains.json" \
	--slurpfile r296 "$tmp/records-296.json" \
	--slurpfile r84532 "$tmp/records-84532.json" \
	--slurpfile files "$tmp/files.json" \
	--slurpfile sha "$tmp/sha.json" \
	--slurpfile house "$tmp/house.json" \
	--arg version "$version" --arg commit "$commit" --arg toolchain "$toolchain" --arg build "$build_cmd" \
	--argjson apps "$(printf '%s\n' $app_urls | jq -R . | jq -s .)" \
	--arg repository "$repository" --arg app "$app_url" --arg readApi "$read_api" --arg ingest "$ingest" \
	--arg mirror "$mirror" --arg bsReadApi "$base_sepolia_read_api" --arg bsIngest "$base_sepolia_ingest" \
	--arg archiveUrl "$archive_url" --arg archiveSha "$archive_sha" --slurpfile archiveFiles "$tmp/archive-files.json" '
def lc: ascii_downcase;
def fail($m): error("agent-manifest: " + $m);
# The creation transaction of $addr named $name in records $recs, or null.
def created($recs; $name; $addr):
  [ $recs[] as $r | ($r.data.transactions // [])[] | objects
    | select(.contractName == $name and .function == null and .status == "0x1" and (.contractAddress | lc) == ($addr | lc))
    | {deployTx: .hash, record: $r.path} ] | first;
def confirmed($recs; $name; $addr):
  created($recs; $name; $addr) as $c
  | if $c == null then fail("no successful \($name) creation at \($addr) in the deploy records") else {address: ($addr | lc)} + $c end;
# A feed some record states for token $addr, or null.
def recordFeed($recs; $addr):
  [ $recs[].data | .. | objects | select((.address? // "" | lc) == ($addr | lc) and .chainlinkUsdFeed? != null) | .chainlinkUsdFeed ] | first;

$chains[0].chains as $c
| $r296[0] as $rh
| $r84532[0] as $rb
| ($c["296"]) as $h
| ([ $rh[].data.frogVaultFactory // empty ] | unique) as $factories
| if ($factories | length) != 1 then fail("296 records name \($factories | length) factories") else . end
| ([ $rh[].data | (.oracleSwapAdapter // empty) | lc ] | unique) as $adapters
| if $adapters != [($h.demo.oracleSwapAdapter | lc)] then fail("296 records and chains.json disagree on OracleSwapAdapter") else . end
| ({tUSDC: ([$rh[].data.usdcUsdFeed // empty] | first), tWBTC: ([$rh[].data.btcUsdFeed // empty] | first)}) as $demoFeeds
| ($house[0] | map(lc)) as $houseOps
| ($houseOps | map(. as $o | select(any($rh[].data.transactions[]?; (.from // "" | lc) == $o and .status == "0x1"))) ) as $houseSeen
| if ($houseOps | length) == 0 or $houseSeen != $houseOps then fail("house operator is not a sender in the 296 records") else . end
| {
  schemaVersion: "1",
  kind: "frogfarm-agent-manifest",
  releaseVersion: $version,
  testnetOnly: true,
  signatureStatus: "UNSIGNED",
  releaseKey: null,
  generatedFrom: {chains: "deploy/chains.json", records: ([$rh[].path, $rb[].path] | sort)},
  skill: {basePath: ("/agents/v1/" + $version), files: $files[0]},
  binary: {
    name: "frogfarm-agent",
    version: $version,
    distribution: "source",
    source: {
      repository: $repository,
      commit: (if $commit == "" then null else $commit end),
      moduleDir: "backend",
      package: "./cmd/frogfarm-agent",
      goToolchain: $toolchain,
      archive: (if $archiveUrl == "" then null else {url: $archiveUrl, sha256: $archiveSha,
        contents: "git archive --format=tar.gz, at commit, of the build inputs of ./cmd/frogfarm-agent: backend/go.mod, backend/go.sum, and the Go, assembly and embedded files of every package in this module that go list -deps names for darwin and linux on amd64 and arm64",
        files: $archiveFiles[0]} end),
      build: $build
    },
    sha256: $sha[0]
  },
  chains: {
    "296": {
      chainId: 296, name: $h.name, key: $h.key, status: "live", testnet: true,
      rpcUrls: $h.rpcUrls, mirrorUrl: $mirror, readApiUrl: $readApi, byoIngestUrl: $ingest, appBaseUrl: $app, appBaseUrls: $apps,
      explorer: $h.explorer, feeMode: "legacy-gasprice", executeGasLimit: 320000,
      houseOperators: $houseOps,
      factory: confirmed($rh; "FrogVaultFactory"; $factories[0]),
      adapters: [ confirmed($rh; "OracleSwapAdapter"; $h.demo.oracleSwapAdapter)
        + {name: "OracleSwapAdapter", tier: 0, demoOnly: true, routeEncoding: "token-pair", spreadBps: $h.demo.adapterSpreadBps} ],
      tokens: ($h.demo | to_entries | map(select(.value | type == "object" and has("address")))
        | map(.key as $sym | .value as $t
          | (recordFeed($rh; $t.address) // $demoFeeds[$sym]) as $rf
          | if $rf != null and ($rf | lc) != ($t.chainlinkUsdFeed | lc) then fail("feed for \($sym) differs between chains.json and records") else . end
          | {key: $sym, value: (confirmed($rh; "DemoToken"; $t.address)
              + {decimals: $t.decimals, feed: ($t.chainlinkUsdFeed | lc), maxSpreadBps: $t.maxSpreadBps, maxStaleness: $t.maxStalenessSeconds})})
        | from_entries)
    },
    "84532": ($c["84532"] as $b | ([ $rb[].data.frogVaultFactory // empty ] | first) as $bf
      | ([ $rb[] | select(.data.pool? != null) ] | first) as $pr
      | if $pr == null then fail("no Uniswap pool record for 84532") else . end
      | if ($pr.data.pool | lc) != ($b.demo.uniswapV3Pool.address | lc) then fail("84532 pool record and chains.json disagree on the pool") else . end
      | if ($pr.data.uniswapV3Adapter | lc) != ($b.demo.uniswapV3Adapter | lc) then fail("84532 pool record and chains.json disagree on the adapter") else . end
      | {
      chainId: 84532, name: $b.name, key: $b.key, status: "live", testnet: true,
      rpcUrls: $b.rpcUrls, readApiUrl: $bsReadApi, byoIngestUrl: $bsIngest, appBaseUrl: $app, appBaseUrls: $apps, explorer: $b.explorer,
      feeMode: "eip1559", executeGasLimit: 600000, houseOperators: $houseOps,
      factory: confirmed($rb; "FrogVaultFactory"; $bf),
      adapters: [ confirmed($rb; "UniswapV3Adapter"; $b.demo.uniswapV3Adapter)
        + {name: "UniswapV3Adapter", tier: 0, demoOnly: false, routeEncoding: "uniswap-v3-path",
           pool: {address: ($pr.data.pool | lc), fee: $pr.data.fee, record: $pr.path}},
        # The guarded adapter trades the same pool on the same packed v3 path, with its on-chain TWAP checks.
        ($b.demo.guardedUniswapV3Adapter as $g
         | ([ $rb[].data | select((.guardedUniswapV3Adapter // "" | lc) == ($g.address | lc)) | .oracleRequired ]) as $gp
         | if ($g.oracleRequired | type) != "boolean" or $gp != [$g.oracleRequired] then
             fail("84532 guarded adapter: chains.json and its deploy record disagree on oracleRequired") else . end
         | confirmed($rb; "GuardedUniswapV3Adapter"; $g.address)
         + {name: "GuardedUniswapV3Adapter", tier: 0, demoOnly: false, routeEncoding: "uniswap-v3-path",
            guarded: true, oracleRequired: $g.oracleRequired,
            pool: {address: ($pr.data.pool | lc), fee: $pr.data.fee, record: $pr.path}}) ],
      tokens: ($b.demo | to_entries | map(select(.value | type == "object" and has("address") and has("decimals")))
        | map(.key as $sym | .value as $t
          | recordFeed($rb; $t.address) as $rf
          | if $rf != null and ($rf | lc) != ($t.chainlinkUsdFeed | lc) then fail("feed for \($sym) differs between chains.json and records") else . end
          | {key: $sym, value: (confirmed($rb; "DemoToken"; $t.address)
              + {decimals: $t.decimals, feed: ($t.chainlinkUsdFeed | lc), maxSpreadBps: $t.maxSpreadBps, maxStaleness: $t.maxStalenessSeconds})})
        | from_entries)
    }),
    "8453": {chainId: 8453, name: $c["8453"].name, key: $c["8453"].key, status: "not-deployed", testnet: false, factory: null},
    "295": {chainId: 295, name: $c["295"].name, key: $c["295"].key, status: "not-deployed", testnet: false, factory: null}
  }
}' >"$tmp/manifest.json"

compare_selftest "$tmp/manifest.json"

# --- Check mode -----------------------------------------------------------------------------------------------------
if [ "$check" = 1 ]; then
	strip='del(.signatureStatus, .releaseKey)'
	jq -S "$strip" "$tmp/manifest.json" >"$tmp/a.json"
	jq -S "$strip" "$out/manifest.json" >"$tmp/b.json"
	cmp -s "$tmp/a.json" "$tmp/b.json" || die "$out/manifest.json is out of date; run scripts/agent-manifest.sh"
	cmp -s "$tmp/SHA256SUMS" "$skill/SHA256SUMS" || die "$skill/SHA256SUMS is out of date; run scripts/agent-manifest.sh"
	echo "agent-manifest: manifest.json and SHA256SUMS are up to date ($(jq -r .signatureStatus "$out/manifest.json"))" >&2
	exit 0
fi

# --- Signing --------------------------------------------------------------------------------------------------------
if [ "$sign" = 1 ]; then
	command -v security >/dev/null 2>&1 || die "--sign needs the macOS security tool"
	command -v ssh-keygen >/dev/null 2>&1 || die "--sign needs ssh-keygen"
	set +x
	# Without -w, find-generic-password prints only the item's attributes, never the secret.
	security find-generic-password -s "$key_service" >/dev/null 2>&1 ||
		die "no Keychain item $key_service; create it with the command at the top of this script"
	keydir=$tmp/key
	(umask 077 && mkdir "$keydir")
	# The key travels Keychain -> pipe -> mode 0600 file. It is never in argv, the environment, or output.
	(umask 077 && security find-generic-password -s "$key_service" -w 2>/dev/null | base64 -d >"$keydir/k" 2>/dev/null) ||
		die "no Keychain item $key_service; create it with the command at the top of this script"
	chmod 600 "$keydir/k"
	[ -s "$keydir/k" ] || die "Keychain item $key_service is empty"
	ssh-keygen -y -f "$keydir/k" >"$tmp/release-key.pub" 2>/dev/null || die "Keychain item $key_service is not an OpenSSH private key"
	pub=$(cut -d' ' -f1,2 "$tmp/release-key.pub")
	case $pub in ssh-ed25519\ *) ;; *) die "the release key must be ed25519" ;; esac
	printf '%s %s\n' "$pub" "$key_service" >"$tmp/release-key.pub"
	fp=$(ssh-keygen -lf "$tmp/release-key.pub" | cut -d' ' -f2)
	jq --sort-keys --arg pub "$pub" --arg fp "$fp" --arg id "$key_service" --arg ns "$namespace" \
		'.signatureStatus = "signed" | .releaseKey = {algorithm: "ssh-ed25519", publicKey: $pub, fingerprint: $fp, identity: $id, namespace: $ns}' \
		"$tmp/manifest.json" >"$tmp/m2.json"
	mv "$tmp/m2.json" "$tmp/manifest.json"
	ssh-keygen -q -Y sign -f "$keydir/k" -n "$namespace" "$tmp/manifest.json" </dev/null >/dev/null 2>&1 ||
		die "ssh-keygen could not sign"
	rm -rf "$keydir"
	printf '%s namespaces="%s" %s\n' "$key_service" "$namespace" "$pub" >"$tmp/allowed_signers"
	ssh-keygen -Y verify -f "$tmp/allowed_signers" -I "$key_service" -n "$namespace" -s "$tmp/manifest.json.sig" \
		<"$tmp/manifest.json" >/dev/null 2>&1 || die "the new signature does not verify"
	cp "$tmp/manifest.json.sig" "$out/manifest.json.sig"
	cp "$tmp/release-key.pub" "$out/release-key-testnet.pub"
	cp "$tmp/allowed_signers" "$out/allowed_signers"
	echo "agent-manifest: signed with $key_service ($fp)" >&2
else
	# An unsigned release has no signing artefacts at all, so nothing on the site vouches for it.
	rm -f "$out/manifest.json.sig" "$out/allowed_signers" "$out/release-key-testnet.pub"
	echo "agent-manifest: UNSIGNED manifest; run with --sign once the Keychain key exists" >&2
fi

cp "$tmp/manifest.json" "$out/manifest.json"
cp "$tmp/SHA256SUMS" "$skill/SHA256SUMS"
echo "agent-manifest: wrote $out/manifest.json and $skill/SHA256SUMS" >&2
