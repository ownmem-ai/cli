/** `ownmem help`, `ownmem help <command>` and `ownmem <command> --help`. */
import { DEFAULT_MAX_BYTES } from "./context.js";
export { VERSION } from "./version.js";
import { VERSION } from "./version.js";
export const INSTALL_CMD = "npm install -g @ownmem/cli";
export const COMMANDS = {
    history: {
        usage: ["ownmem history save", "ownmem history list", "ownmem history restore NAME NEW_DIRECTORY", "ownmem history import FILE NEW_DIRECTORY"],
        summary: "Save encrypted local memory snapshots. Restore Markdown into a NEW folder only. No chats, credentials or automatic uploads.",
        examples: ["ownmem history save", "ownmem history list"],
        notes: ["Keep the vault unlock method separately. Old snapshots retain deleted notes until removed."],
    },
    login: {
        usage: ["ownmem login [--dir PATH] [--server URL] [--no-browser]", "ownmem login --passphrase [--email E] [--passphrase-stdin]"],
        summary: "Sign in on this computer, download your vault and decrypt it into PATH/memories (default ~/ownmem).\n" +
            "By default you approve this computer from a browser where ownmem is open (signed in and unlocked): open the\n" +
            "link (or scan the QR code) and approve; the link carries a fingerprint of this computer's keys, so the page can\n" +
            "check them. Type the 6-digit code only if you enter the address by hand. No passphrase needed.",
        options: [
            ["--dir PATH", "local folder for your memories (default ~/ownmem, or $OWNMEM_DIR)"],
            ["--server URL", "ownmem server (default https://ownmem.ai)"],
            ["--no-browser", "print the approval link but don't open a browser"],
            ["--passphrase", "sign in with your email + vault passphrase instead (keys derived locally, Argon2id)"],
            ["--email E", "account email for --passphrase (asked if missing)"],
            ["--passphrase-stdin", "read the passphrase from the first line of stdin (scripts)"],
        ],
        examples: ["ownmem login", "ownmem login --dir ~/notes/ownmem", "ownmem login --passphrase --email me@example.com"],
        notes: ["Only approve a request you just started yourself: whoever you approve can read all your memories."],
    },
    unlock: {
        usage: ["ownmem unlock [--passphrase-stdin]"],
        summary: "Put the vault key back into the OS keychain after `ownmem lock` (asks for your vault passphrase).\n" +
            "Accounts without a vault passphrase (email code / Google / passkey sign-ups) can't unlock: run `ownmem login`\n" +
            "and approve this computer in your browser instead.",
        options: [["--passphrase-stdin", "read the passphrase from the first line of stdin"]],
        examples: ["ownmem unlock"],
    },
    lock: {
        usage: ["ownmem lock"],
        summary: "Remove the vault key and session from this machine's keychain. Files on disk are not touched; hooks stop\n" +
            "syncing until you unlock. It prints how you'll get back in (`ownmem unlock`, or `ownmem login` for accounts\n" +
            "without a passphrase).",
        examples: ["ownmem lock"],
    },
    logout: {
        usage: ["ownmem logout"],
        summary: "lock + forget this machine's sync state. Your files in ~/ownmem are kept; delete them yourself if you want.",
        examples: ["ownmem logout"],
    },
    status: {
        usage: ["ownmem status [--json]"],
        summary: "Show whether you're logged in, whether the vault key is unlocked, the local folder, the last sync, and for each\n" +
            "agent tool whether the ownmem hooks are configured — and for Codex whether you have trusted them in /hooks.",
        options: [["--json", "machine-readable output"]],
        examples: ["ownmem status", "ownmem status --json"],
    },
    sync: {
        usage: ["ownmem sync [--verify] [--quiet] [--json] [--allow-mass-delete]"],
        summary: "Pull, merge (per-file 3-way merge, like the web app) and push. Conflicts keep both versions.",
        options: [
            ["--verify", "require a matching cloud version and no pending, skipped or in-flight writes before exiting successfully"],
            ["--quiet, -q", "print only conflicts (on stderr)"],
            ["--json", "print the full result as JSON"],
            ["--allow-mass-delete", "apply more local deletions than one sync applies on its own (over 20 files or 20%)"],
        ],
        examples: ["ownmem sync --verify", "ownmem sync", "ownmem sync --quiet"],
    },
    pull: {
        usage: ["ownmem pull [--quiet] [--json]"],
        summary: "Download and merge only; local edits are not uploaded (run `ownmem push` or `ownmem sync` for that).",
        options: [["--quiet, -q", "print only conflicts (on stderr)"], ["--json", "print the full result as JSON"]],
        examples: ["ownmem pull"],
    },
    push: {
        usage: ["ownmem push [--quiet] [--json] [--allow-mass-delete]"],
        summary: "Upload local edits. Same as `ownmem sync`: an upload always merges what is in the cloud first.",
        options: [
            ["--quiet, -q", "print only conflicts (on stderr)"],
            ["--json", "print the full result as JSON"],
            ["--allow-mass-delete", "apply more local deletions than one sync applies on its own (over 20 files or 20%)"],
        ],
        examples: ["ownmem push"],
    },
    context: {
        usage: ["ownmem context [--agent ID] [--max-bytes N]"],
        summary: "Print the resident bundle the SessionStart hook adds: owner rules, shared resident, the agent's resident,\n" +
            "then an index of every other file. Reads the local folder only (run `ownmem sync` first for fresh data).",
        options: [
            ["--agent ID", "agent folder under devices/ (default: $OWNMEM_AGENT, or the only installed agent)"],
            ["--max-bytes N", `hard size cap in bytes, including headers and notes (default ${DEFAULT_MAX_BYTES}, minimum 1000)`],
        ],
        examples: ["ownmem context", "ownmem context --agent claude-macbook-a7k2 --max-bytes 4000"],
    },
    install: {
        usage: ["ownmem install claude|codex [--agent-id ID]"],
        summary: "Add SessionStart, PreToolUse, PostToolUse and Stop hooks, a standing-instructions block, and this agent's\n" +
            "folder devices/<agent-id>/. Claude Code: ~/.claude/settings.json + CLAUDE.md. Codex: ~/.codex/hooks.json +\n" +
            "AGENTS.md. Re-running is safe; other hooks are kept and file permissions are preserved.",
        options: [["--agent-id ID", "agent folder name (default <tool>-<host>-<4 chars>; lowercase letters, digits, dashes)"]],
        examples: ["ownmem install claude", "ownmem install codex", "ownmem install codex --agent-id codex-desktop"],
        notes: [
            "Codex only runs hooks you have trusted: after installing, open Codex, type /hooks, trust the two ownmem hooks,",
            "then start a new session. `ownmem status` shows whether they are trusted.",
        ],
    },
    uninstall: {
        usage: ["ownmem uninstall claude|codex|all"],
        summary: "Remove the ownmem hooks and instructions. A file you haven't touched since install gets its exact original bytes\n" +
            "and permissions back (or is deleted if ownmem created it); a file you edited since keeps your edits and\n" +
            "formatting, only the ownmem entries are cut out. Memories are kept.",
        examples: ["ownmem uninstall codex", "ownmem uninstall all"],
    },
    update: {
        usage: ["ownmem update [--check]", "ownmem upgrade [--check]"],
        summary: "Update the CLI to the latest version on npm: runs `npm install -g @ownmem/cli@<latest>` for the npm\n" +
            "installation this ownmem runs from, and shows old → new version. Nothing else is run. If npm's global folder\n" +
            "isn't writable, or ownmem came from npx / pnpm / yarn / bun / a source checkout, it prints the command to run\n" +
            "instead. ownmem never updates itself on its own: interactive commands print a one-line notice (at most one\n" +
            "anonymous check of registry.npmjs.org per day; never inside hooks).",
        options: [["--check", "only check whether a newer version exists"]],
        examples: ["ownmem update", "ownmem update --check", "npm install -g @ownmem/cli@latest   # same thing, by hand"],
        notes: [
            "Turn the daily check off with OWNMEM_NO_UPDATE_CHECK=1 (it is also off in CI).",
            "Codex: if `ownmem status` says the hooks aren't trusted after an update, trust them again in Codex (/hooks).",
        ],
    },
    hook: {
        usage: ["ownmem hook session-start|pre-write|post-write|stop --agent ID [--tool claude|codex] [--timeout SECONDS]"],
        summary: "Used by the installed hooks; you don't need to run it. session-start syncs and prints the context as\n" +
            "hookSpecificOutput.additionalContext; pre-write can block with exit 2. post-write syncs and stop checks layout.",
        options: [
            ["--agent ID", "agent folder under devices/"],
            ["--tool T", "which tool runs the hook"],
            ["--timeout SECONDS", "give up on the network sync after this long (25 s start/pre, 45 s post, 52 s stop)"],
            ["--max-bytes N", `cap for the whole JSON line session-start prints (default ${DEFAULT_MAX_BYTES})`],
        ],
        examples: ["ownmem hook session-start --agent claude-macbook-a7k2"],
    },
};
export const COMMAND_NAMES = Object.keys(COMMANDS);
export function commandHelp(cmd) {
    const h = COMMANDS[cmd];
    const out = [`Usage: ${h.usage.join("\n       ")}`, "", h.summary];
    if (h.options?.length) {
        const w = Math.max(...h.options.map(([o]) => o.length));
        out.push("", "Options:", ...h.options.map(([o, d]) => `  ${o.padEnd(w)}  ${d}`), `  ${"--help, -h".padEnd(w)}  show this help`);
    }
    else
        out.push("", "Options:", "  --help, -h  show this help");
    if (h.examples?.length)
        out.push("", "Examples:", ...h.examples.map((e) => `  ${e}`));
    if (h.notes?.length)
        out.push("", ...h.notes);
    return out.join("\n");
}
export function mainHelp() {
    const line = (c, d) => `  ${c.padEnd(10)} ${d}`;
    return `ownmem ${VERSION} — one end-to-end encrypted memory for every agent (nest mode)

Usage: ownmem <command> [options]
       ownmem <command> --help     (or: ownmem help <command>)

Account
${line("login", "approve this computer in your browser (or --passphrase) and download your vault")}
${line("history", "save, list or recover encrypted notes into a fresh folder")}
${line("status", "logged in? unlocked? folder, last sync, hooks per tool (and Codex trust)")}
${line("lock", "remove the vault key from this machine (files stay)")}
${line("unlock", "put the key back (passphrase accounts; others: ownmem login)")}
${line("logout", "lock + forget this machine's sync state (files stay)")}
${line("update", "update the CLI to the latest version (alias: upgrade)")}

Sync (local folder ⇄ encrypted vault)
${line("sync", "pull + merge + push")}
${line("pull", "download and merge only")}
${line("push", "upload (merges the cloud first; same as sync)")}

Agents
${line("install", "claude|codex: add hooks + instructions for that tool")}
${line("uninstall", "claude|codex|all: remove them (memories are kept)")}
${line("context", "print the session bundle the hook loads")}
${line("hook", "session-start|pre-write|post-write|stop (run by the installed hooks)")}

Quick start
  ${INSTALL_CMD}
  ownmem login
  ownmem install claude      # and/or: ownmem install codex  (then trust the hooks in Codex: /hooks)
  ownmem status

Environment: OWNMEM_DIR (folder), OWNMEM_CONFIG_DIR, OWNMEM_SECRET_STORE=file (no OS keychain; 0600 file),
             OWNMEM_NO_UPDATE_CHECK=1 (no daily "new version" check).
Docs: https://ownmem.ai/docs/nest-mode`;
}
