# ownmem CLI — nest mode

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org)
[![Works with Claude Code and Codex](https://img.shields.io/badge/works%20with-Claude%20Code%20%7C%20Codex-555.svg)](https://ownmem.ai/docs/nest-mode?ref=gh-cli)

**Shared memory for Claude Code and Codex: one end-to-end encrypted vault, synced to a local Markdown folder and loaded by session hooks.** Website: [ownmem.ai](https://ownmem.ai/?ref=gh-cli)

One end-to-end encrypted memory for every coding agent. `ownmem` syncs your [ownmem](https://ownmem.ai/?ref=gh-cli) vault to a
plain Markdown folder (`~/ownmem/memories`) and wires Claude Code and Codex CLI hooks so every session starts with
your rules and resident memory, and everything an agent writes is encrypted on your machine and synced to all
your other machines and to the ownmem web app. No git, no server that can read your notes.

Install from npm (Node ≥ 20):

```bash
npm install -g @ownmem/cli@latest
```

```bash
ownmem login                            # approve this computer in your browser (open the link / scan the QR)
#   or: ownmem login --passphrase         # email + vault passphrase (keys derived locally)
ownmem install claude                   # and/or: ownmem install codex
ownmem status                           # ✅/⚠️ checklist: logged in, unlocked, last sync, hooks per tool, Codex trust
```

**Codex: trust the hooks.** Codex doesn't run new hooks until you trust them, so after `ownmem install codex` your
memory isn't loaded yet: open Codex (`codex`), type `/hooks`, review the four ownmem hooks (SessionStart, PreToolUse, PostToolUse and Stop)
and trust them, then start a new session. `ownmem status` shows `trust: trusted` once that's done. (Codex desktop app:
Settings → Hooks.) Claude Code has no such step: start a new session after `ownmem install claude`.

**Update:** `ownmem update` (or `npm install -g @ownmem/cli@latest`). ownmem never updates itself; at most once a
day, interactive commands (not the hooks) ask the public npm registry anonymously for the latest version and print a
one-line notice when there's a newer one. Off with `OWNMEM_NO_UPDATE_CHECK=1` (and in CI). If you reinstall ownmem
somewhere else, re-run `ownmem install codex` and re-trust the hooks in Codex (`/hooks`).

Every command has help: `ownmem <command> --help` or `ownmem help <command>`.

Full guide: https://ownmem.ai/docs/nest-mode?ref=gh-cli. Agents without hooks (Claude.ai, ChatGPT, Cursor) can use the same memory through the remote MCP server: [ownmem-ai/memory](https://github.com/ownmem-ai/memory).

**Browser approval (no passphrase needed):** `ownmem login` creates a hybrid key pair, ECDH P-256 + ML-KEM-768
(FIPS 203, post-quantum), and prints a link + QR. The link's `#fragment` holds the SHA-256 fingerprint of both public
keys; browsers never send it to the server, so the approval page can check that the keys the server relays are
really this machine's. Open the link where ownmem is open and unlocked and approve (a 6-digit code is the fallback
check, only if you type the address by hand). The browser seals the vault key with both key exchanges
(ECDH + ML-KEM → HKDF-SHA256 over the full transcript → AES-256-GCM); the server only relays ciphertext and hands
the CLI a session once, so recorded traffic stays safe even against a future quantum computer. ML-KEM comes from
[`@noble/post-quantum`](https://github.com/paulmillr/noble-post-quantum) (MIT; self-audited by its author, not yet
independently audited), which is why it is only ever used together with ECDH: the key stays protected if
either one holds. Only approve requests you started yourself. Without a passphrase the session can't be
renewed silently: when it expires (30 days unused), run `ownmem login` again.

## How it works

```
~/ownmem/memories/**  ⇄  zip (fflate) → pad to 64 KiB → AES-256-GCM(DEK)  ⇄  ownmem.ai (ciphertext only)
```

- **Same format and keys as the web app** (byte-compatible; the core modules in `src/core/` are copied from the
  web client): passphrase → Argon2id (64 MiB, 3 passes) → HKDF → KEK + authKey. The authKey signs in (the server
  stores only its SHA-256), the KEK unwraps the vault key (DEK). The passphrase never leaves the terminal prompt
  and is never stored.
- **Key at rest:** the DEK, the authKey (to renew the session) and the session cookie live in the OS credential
  store (macOS Keychain, Windows Credential Manager, libsecret on Linux) via `@napi-rs/keyring`. `ownmem lock`
  removes them; `ownmem unlock` asks for the passphrase again. Without a credential store you can opt in to a
  `0600` file with `OWNMEM_SECRET_STORE=file`.
- **Sync** is the web app's: per-file three-way merge against the last synced version. One side changed → take
  it; both changed → the cloud version stays at the path and yours is kept next to it as
  `name.conflict-<device>-<time>.md`; an edit beats a concurrent delete; chats merge by message id. Uploads use
  optimistic concurrency (409 → pull, merge, retry). Chats in your vault are carried through untouched.
- **Layout (nest conventions):**

  | Path | Who writes | Loaded |
  |---|---|---|
  | `shared/queen/rules.md` | you only | every session (highest priority) |
  | `shared/resident.md` | you / Distill in the app | every session |
  | `shared/**` (topics, `index.md`) | you / Distill | on demand |
  | `devices/<agent-id>/resident.md` | that agent | every session (for that agent) |
  | `devices/<agent-id>/**` | that agent only | on demand |

  Agent ids look like `claude-<host>-<4 chars>`; each tool on each machine gets its own folder, so agents never
  write the same file. The web app shows them as device folders and its Distill merges them into `shared/`.

## Commands

| Command | What it does |
|---|---|
| `ownmem login [--email E] [--dir PATH] [--server URL] [--passphrase-stdin]` | sign in, download and decrypt into `PATH/memories` |
| `ownmem sync` / `pull` / `push` | merge local edits with the cloud (`--quiet`, `--json`) |
| `ownmem context [--agent ID] [--max-bytes N]` | print the resident bundle: rules, shared resident, agent resident, file index |
| `ownmem install claude\|codex [--agent-id ID]` | SessionStart, PreToolUse, PostToolUse and Stop hooks, standing instructions in `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md`, agent folder |
| `ownmem uninstall claude\|codex\|all` | remove hooks and instructions (memories stay); untouched files get their exact original bytes back |
| `ownmem status [--json]` | ✅/⚠️ checklist: logged in?, key unlocked?, local folder, last sync, hooks configured per tool, and whether Codex trusts them |
| `ownmem lock` / `unlock` / `logout` | remove the key from this machine / put it back / forget this machine. After `lock`, passphrase accounts run `ownmem unlock`; accounts without a passphrase run `ownmem login` and approve in the browser |
| `ownmem update [--check]` | update to the latest npm version (`npm install -g @ownmem/cli@<latest>` for this installation; alias `upgrade`). Prints the command instead for npx / pnpm / yarn / bun / source checkouts or a root-owned npm folder |
| `ownmem <command> --help` | usage, options and examples for any command (also `ownmem help <command>`) |

Hooks never block your agent: if the network is down the session starts with the local copy and a note.
Codex hooks go in `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`), where Codex discovers user hooks; a
`[core] hooksPath` entry in `config.toml` is not a Codex setting and is ignored. Install records the sha256 of what it
wrote plus each file's original bytes and permissions (`~/.config/ownmem/installs.json`): if the file is unchanged
when you uninstall, the original comes back byte for byte (or the file is deleted if ownmem created it); if you
edited it since, only the ownmem entries are cut out and your formatting and permissions stay. The session bundle
is capped at 9,000 bytes by default (under Claude Code's 10,000-character limit for hook context); the cap counts
every byte written to stdout, including the final newline and, for the hook, the JSON wrapper.

**Google sign-in accounts:** log in with your account email and your **vault passphrase** (the one you set on
first sign-in at ownmem.ai/chat/welcome), not your Google password. If you never created a vault, open
https://ownmem.ai/chat once first.

## Develop

```bash
npm install && npm test   # builds dist/ then runs the unit tests; dist/ is committed (installs from the GitHub tarball need no build): rebuild before committing
# end-to-end against a LOCAL ownmem-app dev server (scripted test model), never production:
#   (in ownmem-app) OWNMEM_TEST_MOCK_MODEL=1 NEXT_DIST_DIR=.next-cli-e2e npx next dev -p 3101
OWNMEM_APP_DIR=../ownmem-app BASE=http://localhost:3101 node test/e2e/web-compat.mjs
OWNMEM_APP_DIR=../ownmem-app BASE=http://localhost:3101 node test/e2e/device-link.mjs
```

Dependencies: `hash-wasm` (Argon2id, MIT), `fflate` (zip, MIT) — the same libraries and versions as the web
client — and `@napi-rs/keyring` (OS credential store, MIT). Everything else is Node's standard library
(WebCrypto, `fetch`, `util.parseArgs`).

MIT licensed.

### Memory write hooks

Reinstall only when you want to activate these hooks. SessionStart includes up to six recently edited Markdown paths from the last seven days, budget permitting. This is a local view of file modification times, not a history log.
PreToolUse refreshes targeted memory writes (Claude Write/Edit/MultiEdit, Codex apply_patch/Edit/Write). Re-read a changed target before retrying. If refresh fails, a targeted write is blocked. Shell writes bypass this check.
PostToolUse syncs changes, coalescing follow-up pushes within two seconds. Stop retries sync and checks your device folder for large files, missing descriptions, missing index entries and broken Markdown links. Claude gets one correction request per Stop chain. Codex gets diagnostics on stderr.
Split topics above 300 lines or 32 KiB. Keep resident.md within 4096 bytes. The 512 KiB hard limit applies to each text file. Writes whose final size cannot be predicted are checked at scan time. Skipped files stay local and previous synced copies are protected.

### Concurrent sessions and disposable machines (0.1.7)

- Use one CLI configuration per local mirror and a distinct agent folder per tool. Run the installer again for each tool to enable the new hooks. Review changed hooks in Codex. No existing notes are moved.
- A successful pre-write hook reserves its paths in the local configuration for up to 90 seconds. A matching post-write releases them. If another session targets the same path, re-read and retry. This is local coordination for supported tools only. It cannot protect shell writes, other machines or edits after expiry.
- A version conflict retries the original edits against the cloud with jitter, up to five upload attempts. Replays of identical conflict contents reuse an existing sibling for the same path across devices. Existing duplicates are left alone.
- Post-write and Stop return code 1 for unconfirmed sync, including deferred edits. Check stderr. The local files hold pending writes. With the vault unlocked, `ownmem status --json` reports `pendingSync` as true, false or null (unknown). This compares with the last synced copy, without checking the cloud.
- Before discarding an ephemeral machine, finish all writers and run `ownmem sync --verify`. Exit 0 means the cloud version was confirmed and the local scan had no outstanding changes or skipped text files at that check. On failure retain the mirror, resolve warnings and retry. Later edits require a new check. This command does not wait for other devices to download the version.
