# ownmem CLI — nest mode

One end-to-end encrypted memory for every coding agent. `ownmem` syncs your [ownmem](https://ownmem.ai) vault to a
plain Markdown folder (`~/ownmem/memories`) and wires Claude Code and Codex CLI hooks so every session starts with
your rules and resident memory, and everything an agent writes is encrypted on your machine and synced to all
your other machines and to the ownmem web app. No git, no server that can read your notes.

```bash
npm install -g https://github.com/ownmem-ai/cli/archive/refs/heads/main.tar.gz   # Node ≥ 20
ownmem login                            # approve this computer in your browser (type the 6-digit code)
#   or: ownmem login --passphrase         # email + vault passphrase (keys derived locally)
ownmem install claude                   # and/or: ownmem install codex
```

Full guide: https://ownmem.ai/docs/nest-mode

**Browser approval (no passphrase needed):** `ownmem login` creates an ECDH P-256 key pair and prints a link + QR and
a 6-digit code. Open the link where ownmem is open and unlocked, type the code, approve. The browser seals the
vault key for this machine's public key (ECDH → HKDF → AES-256-GCM); the server only relays ciphertext and hands
the CLI a session once. Only approve requests you started yourself. Without a passphrase the session can't be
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
| `ownmem install claude\|codex [--agent-id ID]` | SessionStart (sync + context) and Stop (sync) hooks, standing instructions in `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md`, agent folder |
| `ownmem uninstall claude\|codex\|all` | remove hooks and instructions (memories stay) |
| `ownmem status` / `lock` / `unlock` / `logout` | account state and key handling |

Hooks never block your agent: if the network is down the session starts with the local copy and a note.
Codex asks you to review and trust new hooks the next time it starts.

**Google sign-in accounts:** log in with your account email and your **vault passphrase** (the one you set on
first sign-in at ownmem.ai/chat/welcome), not your Google password. If you never created a vault, open
https://ownmem.ai/chat once first.

## Develop

```bash
npm install && npm run build && npm test   # dist/ is committed (installs from the GitHub tarball need no build): rebuild before committing
# end-to-end against a LOCAL ownmem-app dev server (scripted test model), never production:
#   (in ownmem-app) OWNMEM_TEST_MOCK_MODEL=1 NEXT_DIST_DIR=.next-cli-e2e npx next dev -p 3101
OWNMEM_APP_DIR=../ownmem-app BASE=http://localhost:3101 node test/e2e/web-compat.mjs
```

Dependencies: `hash-wasm` (Argon2id, MIT), `fflate` (zip, MIT) — the same libraries and versions as the web
client — and `@napi-rs/keyring` (OS credential store, MIT). Everything else is Node's standard library
(WebCrypto, `fetch`, `util.parseArgs`).

MIT licensed.
