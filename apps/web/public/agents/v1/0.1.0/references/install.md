# Install: verify, build, register

`frogfarm-agent` 0.1.0 is built from source at the commit that the signed manifest pins. There is no downloadable
binary yet. A build with the pinned Go toolchain and the flags below is reproducible: the same commit gives the same
bytes on any machine, so you can compare your build with `binary.sha256` in the manifest.

## 1. Verify the manifest

```sh
mkdir frogfarm-release && cd frogfarm-release
curl -fsSO https://<site>/agents/v1/manifest.json
jq -r .signatureStatus manifest.json
```

Read `signatureStatus` before fetching anything else. A manifest whose `signatureStatus` is `UNSIGNED` has no
signature files on the site, so do not fetch them: tell the user it is an unsigned testnet preview, and go on to
section 2 only if they agree. Only when it is `signed`, fetch and verify the signature:

```sh
curl -fsSO https://<site>/agents/v1/manifest.json.sig
curl -fsSO https://<site>/agents/v1/allowed_signers
ssh-keygen -Y verify -f allowed_signers -I frogfarm-agent-release-testnet \
  -n frogfarm-agent-manifest -s manifest.json.sig < manifest.json
jq -r .releaseKey.fingerprint manifest.json
```

`ssh-keygen` prints `Good "frogfarm-agent-manifest" signature for frogfarm-agent-release-testnet`. The owner
compares the fingerprint with the one Frog Farm shows. The release key is a testnet-only key.

Stop if verification fails or the fingerprint differs.

## 2. Verify the skill files

```sh
jq -r '.skill.files | to_entries[] | "\(.value)  \(.key)"' manifest.json > skill.sha256
cd /path/to/skill && shasum -a 256 -c /path/to/frogfarm-release/skill.sha256
```

`SHA256SUMS` in the skill directory holds the same hashes in `sha256sum -c` form. To install the skill for Claude
Code, copy the verified files into `.claude/skills/frogfarm-agent/` in the project, keeping `references/` and
`assets/`. Codex, Cursor and other hosts read `AGENTS.md` instead.

## 3. Build

If `binary.source.commit` is null, no build is pinned. Follow the choice in `SKILL.md` section 3: stop, or, on
testnet and only if the user says so, use a frogfarm-agent the user built and gives you the absolute path to, in
practice mode only. Never search for a binary, and never build from a branch or `@latest`.

From a clone:

```sh
commit=$(jq -r .binary.source.commit manifest.json)
toolchain=$(jq -r .binary.source.goToolchain manifest.json)
git clone https://github.com/Papi94/frog-farm-xyz.git frogfarm-src
cd frogfarm-src
git checkout --detach "$commit"
test "$(git rev-parse HEAD)" = "$commit" && echo commit-ok
cd backend
GOTOOLCHAIN=$toolchain go mod verify
GOTOOLCHAIN=$toolchain CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' \
  -o frogfarm-agent ./cmd/frogfarm-agent
shasum -a 256 frogfarm-agent
```

If the clone fails, for example because the repository is private, tell the user and offer two choices: wait for
the signed release, or ask the owner for source access. While the repository is private, the owner publishes a
source archive only with approval. Only if the verified manifest pins `binary.source.archive`, build from it: it
is `git archive` at the pinned commit of the build inputs of `cmd/frogfarm-agent`, listed in `archive.files`,
served from the same site:

```sh
toolchain=$(jq -r .binary.source.goToolchain manifest.json)
url=$(jq -r .binary.source.archive.url manifest.json)
want=$(jq -r .binary.source.archive.sha256 manifest.json)
curl -fsS "https://<site>$url" -o frogfarm-agent-src.tar.gz
test "$(shasum -a 256 frogfarm-agent-src.tar.gz | cut -d' ' -f1)" = "$want" && echo archive-ok
mkdir frogfarm-src && tar -xzf frogfarm-agent-src.tar.gz -C frogfarm-src && cd frogfarm-src/backend
GOTOOLCHAIN=$toolchain go mod verify
GOTOOLCHAIN=$toolchain CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' \
  -o frogfarm-agent ./cmd/frogfarm-agent
```

Stop if `archive-ok` does not print. With no archive in the manifest and no clone, tell the user and stop.

- `GOTOOLCHAIN` makes Go fetch the pinned toolchain through the Go module proxy and its checksum database.
- `-buildvcs=false` keeps the git state of your clone out of the binary, so a clone and the archive give the same
  hash.
- Compare the hash with `binary.sha256["<os>-<arch>"]`, for example `darwin-arm64` or `linux-amd64`, when the
  manifest has one. A mismatch means a different commit, toolchain or flag. Stop and tell the user.
- The binary adds no Go module dependencies beyond the repository's `go.sum`.

Then check what is compiled in:

```sh
./frogfarm-agent version
./frogfarm-agent manifest
./frogfarm-agent tools
```

The chains, factories, adapters, tokens, feeds and RPC URLs that `manifest` prints must equal the verified
manifest's. The two use different shapes, so compare them through `assets/manifest-compare.jq` from the skill, in
bash or zsh. Any output means stop:

```sh
diff <(jq -S -f /path/to/skill/assets/manifest-compare.jq manifest.json) \
  <(./frogfarm-agent manifest | jq -S -f /path/to/skill/assets/manifest-compare.jq)
```

`tools` lists exactly 12 tools. Move the binary somewhere stable and note its absolute path.

## 4. Register the local MCP server

The server speaks MCP over stdio. Flags:

| Flag | Default | Meaning |
|---|---|---|
| `--chain` | `296` | `296` Hedera testnet, or `84532` Base Sepolia. Mainnet IDs exit with an error. |
| `--vault` | required | The vault this server works on. Tool arguments cannot change it. |
| `--practice` | on | Dry-runs every tool that would change state. |
| `--live` | off | Sends real transactions. Replaces `--practice`; passing both is an error. |
| `--rpc` | first pinned | Must be one of the manifest's RPC URLs. |

Keys come only from environment variables naming files that only the user can read, mode 0600:
`OPERATOR_KEY_FILE`, or `OPERATOR_KEYSTORE_FILE` with `OPERATOR_PASSWORD_FILE`; and `REPORTER_KEY_FILE`, or
`REPORTER_KEYSTORE_FILE` with `REPORTER_PASSWORD_FILE`. Leave them out to run key-free. The user adds them, not you.

**Claude Code**, project scope, written to `.mcp.json`:

```sh
claude mcp add --scope project frogfarm -- /abs/path/frogfarm-agent mcp --chain 296 --vault 0xVAULT --practice
```

or by hand:

```json
{
  "mcpServers": {
    "frogfarm": {
      "command": "/abs/path/frogfarm-agent",
      "args": ["mcp", "--chain", "296", "--vault", "0xVAULT", "--practice"],
      "env": {
        "OPERATOR_KEYSTORE_FILE": "/abs/path/keys/operator.json",
        "OPERATOR_PASSWORD_FILE": "/abs/path/keys/operator.pass",
        "REPORTER_KEYSTORE_FILE": "/abs/path/keys/reporter.json",
        "REPORTER_PASSWORD_FILE": "/abs/path/keys/reporter.pass"
      }
    }
  }
}
```

**Codex**, `~/.codex/config.toml`:

```toml
[mcp_servers.frogfarm]
command = "/abs/path/frogfarm-agent"
args = ["mcp", "--chain", "296", "--vault", "0xVAULT", "--practice"]

[mcp_servers.frogfarm.env]
OPERATOR_KEYSTORE_FILE = "/abs/path/keys/operator.json"
OPERATOR_PASSWORD_FILE = "/abs/path/keys/operator.pass"
REPORTER_KEYSTORE_FILE = "/abs/path/keys/reporter.json"
REPORTER_PASSWORD_FILE = "/abs/path/keys/reporter.pass"
```

**Cursor**, `.cursor/mcp.json`: the same JSON as Claude Code's.

Omit `env` entirely to run key-free.

**Going live.** Only after the user says so, and only with a release binary. Any other binary stays in practice
mode. The manifest comparison in section 3 checks consistency, not a signature. All of these must hold:

- The `manifest.json` you verified in section 1 has `signatureStatus` `signed` and a non-null
  `binary.source.commit`.
- The pinned hash is `binary.sha256["<os>-<arch>"]` in that file, for the user's platform: `darwin-arm64`,
  `darwin-amd64`, `linux-amd64` or `linux-arm64`. It must be present.
- The binary's self-report equals the pinned hash. `vault_status` returns `result.manifest.binary.sha256`, which the
  running binary computes from its own executable. A self-report alone is not proof: a modified binary can report
  any value.
- A hash not taken from the binary equals the pinned hash too, for the exact path the MCP config runs. If, earlier
  in this conversation, you built that binary from the pinned commit in section 3 and registered it yourself, check
  it yourself. Registered yourself means you ran the `mcp add` command with that exact absolute path, or you wrote
  or copied the Frog Farm template's project-local config, `opencode.json` or `.mcp.json` in the current project
  directory. For a config you wrote or copied, read that one file only to confirm its command is the path you
  built. If the command is `{env:FROGFARM_AGENT_BIN}` or `${FROGFARM_AGENT_BIN}`, run `printenv FROGFARM_AGENT_BIN`
  and confirm it prints that path. Then run `shasum -a 256 <that path>`. This is not a disk search. Never search the
  home directory, and never open global or home configs such as `~/.claude.json` or `~/.config/opencode/*`.
  Otherwise, for example a prebuilt release or a path the user gave you, ask the user to paste
  `shasum -a 256 <path>` for the exact path their MCP config runs, in this conversation. Never reuse a path from
  memory or an earlier conversation. With no path or no hash from the user, stay in practice.

When every item passes, show the user one line with the hash shortened, such as
`✓ Agent program matches the signed release, sha256 5f95…a982`. The user only has to say "go live".

Then switch to live. If you registered the server yourself earlier in this conversation, update that same
registration with `--live` in place of `--practice`, and change nothing else. In Claude Code, run
`claude mcp remove --scope project frogfarm`, then the `claude mcp add` command above with `--live`. In a
project-local `opencode.json` or `.mcp.json` you wrote or copied, run
`perl -pi -e 's/"--practice"/"--live"/' <that file>`. Then ask the user to restart the host and continue this
conversation, in Claude Code with `claude --continue`. Otherwise ask the user to change `--practice` to `--live`
in their MCP config and restart the host session. Call `vault_status` and confirm `practiceMode: false` before any
trade; if it still says practice, stop. Call
`authorize_reporter` again and see `submission.status: accepted` before sending any report.

**Already registered.** If the host already lists the frogfarm tools, use them and do not look for the binary on
disk. Never search the user's home directory or open, grep or parse host configuration files such as
`~/.claude.json`, `.mcp.json`, `~/.codex/config.toml`, `~/.config/opencode/*` or `.cursor/mcp.json`. If you built
and registered the binary yourself earlier in this conversation, you already know its path. The one exception for
config files is the project-local `opencode.json` or `.mcp.json` you wrote or copied from the Frog Farm template,
which you may read at go-live as described above. Otherwise ask the user to paste `frogfarm-agent version` and
`shasum -a 256 <path>` if you need them.

## 5. CLI fallback

Every tool also runs from the shell with the same flags and prints the same JSON envelope, `frogfarm.mcp.data.v1`,
on one line. A refusal exits 1 with `error.code` set.

```sh
frogfarm-agent status   --chain 296 --vault 0xVAULT
frogfarm-agent limits   --chain 296 --vault 0xVAULT --grant 7
frogfarm-agent quote    --chain 296 --vault 0xVAULT --grant 7 --amount 10000000
frogfarm-agent simulate --chain 296 --vault 0xVAULT --grant 7 --amount 10000000
frogfarm-agent activity --chain 296 --vault 0xVAULT --grant 7
frogfarm-agent call propose_permission '{"…": "…"}' --chain 296 --vault 0xVAULT
```

Use `frogfarm-agent tools` for each tool's exact input schema. Every schema rejects unknown arguments.
