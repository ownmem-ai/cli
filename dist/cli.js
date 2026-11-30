/**
 * ownmem — nest mode CLI. One end-to-end encrypted memory for every agent, no git.
 * Usage: ownmem <command> [options]   (ownmem help)
 */
import { parseArgs } from "node:util";
import path from "node:path";
import { loginWithPassphrase, loginWithDeviceLink, unlockWithPassphrase, readPassphrase, readLine } from "./session.js";
import { encodeQR } from "qr";
import { spawn } from "node:child_process";
import { runSync, formatResult } from "./sync.js";
import { buildContext, DEFAULT_MAX_BYTES } from "./context.js";
import { installTool, uninstallTool, isTool, seedAgentFolder, TOOLS } from "./install.js";
import { deleteSecrets, loadSecrets, storeKind } from "./secrets.js";
import { clearState, configDir, defaultRoot, DEFAULT_SERVER, loadState, requireState, saveState, shortHost, UserError } from "./state.js";
import { deviceFolder } from "./core/layout.js";
import { randomBytes, toHex } from "./core/crypto.js";
const VERSION = "0.1.0";
const HELP = `ownmem ${VERSION} — one end-to-end encrypted memory for every agent (nest mode)

Usage: ownmem <command> [options]

Account
  login [--server URL] [--dir PATH] [--no-browser]
                       Approve this computer from a browser where ownmem is open: type the 6-digit code
                       shown here. No passphrase needed; the vault key is sealed for this machine only.
  login --passphrase [--email E] [--passphrase-stdin]
                       Or sign in with your email + vault passphrase (keys derived locally).
                       Either way the vault is downloaded and decrypted into PATH/memories (default ~/ownmem).
  unlock [--passphrase-stdin]   Put the vault key back into the OS keychain after \`lock\`.
  lock                 Remove the vault key and session from the keychain (files stay on disk).
  logout               lock + forget this machine's sync state (files stay on disk).
  status               Account, folder, version, agents, key store.

Sync (local folder ⇄ encrypted vault, per-file 3-way merge like the web app)
  sync [--quiet] [--json]   pull + merge + push
  pull [--quiet] [--json]   download and merge only
  push [--quiet] [--json]   same as sync (an upload always merges what is in the cloud first)

Agents
  context [--agent ID] [--max-bytes N]   Print the resident bundle (owner rules, shared resident,
                       your resident, file index), size-capped (default ${DEFAULT_MAX_BYTES} bytes).
  install claude|codex [--agent-id ID]   Add SessionStart/Stop hooks + standing instructions and
                       create /memories/devices/<agent-id>/ for that tool on this machine.
  uninstall claude|codex|all             Remove the hooks and instructions (memories are kept).
  hook session-start|stop --agent ID   (used by the installed hooks; never fails)

Environment: OWNMEM_DIR (folder), OWNMEM_CONFIG_DIR, OWNMEM_SECRET_STORE=file (no OS keychain; 0600 file).
Docs: https://ownmem.ai/docs/nest-mode`;
async function main(argv) {
    const [cmd, ...rest] = argv;
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
            email: { type: "string" },
            server: { type: "string" },
            dir: { type: "string" },
            "passphrase-stdin": { type: "boolean" },
            passphrase: { type: "boolean" },
            "no-browser": { type: "boolean" },
            quiet: { type: "boolean", short: "q" },
            json: { type: "boolean" },
            agent: { type: "string" },
            "agent-id": { type: "string" },
            tool: { type: "string" },
            "max-bytes": { type: "string" },
            timeout: { type: "string" },
        },
    });
    switch (cmd) {
        case undefined:
        case "help":
        case "--help":
        case "-h":
            console.log(HELP);
            return 0;
        case "--version":
        case "-v":
        case "version":
            console.log(VERSION);
            return 0;
        case "login": {
            const server = values.server ?? loadState()?.server ?? DEFAULT_SERVER;
            const root = path.resolve(values.dir ?? loadState()?.root ?? defaultRoot());
            if (!values.passphrase && !values["passphrase-stdin"] && !values.email) {
                const { email } = await loginWithDeviceLink({
                    server, root, label: `ownmem CLI on ${shortHost()}`,
                    onPrompt: ({ url, code }) => {
                        console.log("Approve this computer from a browser where ownmem is open (signed in and unlocked):");
                        console.log(`\n  ${url}\n`);
                        try {
                            console.log(encodeQR(url, "term"));
                        }
                        catch { /* terminal without QR support */ }
                        console.log(`Then type this code there:  ${code}\n`);
                        console.log("Only approve it yourself, on your own account. Waiting (5 minutes)…");
                        if (!values["no-browser"])
                            openBrowser(url);
                    },
                });
                const r = await runSync("sync");
                console.log(`Logged in as ${email} on ${new URL(server).origin}. Key stored in: ${storeKind()}.`);
                console.log(`Memories: ${path.join(root, "memories")}`);
                console.log(formatResult(r, "sync"));
                return 0;
            }
            const email = values.email ?? (await readLine("Email: "));
            if (!email)
                throw new UserError("Email is required.");
            const passphrase = await readPassphrase("Vault passphrase (not your Google password): ", Boolean(values["passphrase-stdin"]));
            process.stderr.write("Deriving keys (Argon2id, 64 MiB)…\n");
            await loginWithPassphrase({ server, email, passphrase, root });
            const r = await runSync("sync");
            console.log(`Logged in as ${email.toLowerCase()} on ${new URL(server).origin}. Key stored in: ${storeKind()}.`);
            console.log(`Memories: ${path.join(root, "memories")}`);
            console.log(formatResult(r, "sync"));
            return 0;
        }
        case "unlock": {
            const s = requireState();
            if (!s.wrappedDek)
                throw new UserError("This vault has no passphrase. Run: ownmem login (approve from your browser).");
            const passphrase = await readPassphrase("Vault passphrase: ", Boolean(values["passphrase-stdin"]));
            await unlockWithPassphrase(s, passphrase);
            console.log(`Unlocked. Key stored in: ${storeKind()}.`);
            return 0;
        }
        case "lock": {
            const s = requireState();
            await deleteSecrets(s.server, s.email);
            console.log("Locked: the vault key and session were removed from this machine. Files on disk were not touched.");
            return 0;
        }
        case "logout": {
            const s = loadState();
            if (s)
                await deleteSecrets(s.server, s.email);
            clearState();
            console.log(`Logged out. Your files in ${s?.root ?? defaultRoot()} were kept; delete them yourself if you want.`);
            return 0;
        }
        case "status": {
            const s = loadState();
            if (!s) {
                console.log("Not logged in. Run: ownmem login");
                return 1;
            }
            const unlocked = Boolean(await loadSecrets(s.server, s.email).catch(() => null));
            const out = {
                account: s.email, server: s.server, folder: path.join(s.root, "memories"), version: s.baseVersion,
                lastSync: s.lastSyncAt ? new Date(s.lastSyncAt).toISOString() : null,
                keyStore: storeKind(), unlocked, device: s.device, agents: s.agents, config: configDir(),
                sizeBytes: s.sizeBytes ?? null, quotaBytes: s.quotaBytes ?? null,
            };
            console.log(values.json ? JSON.stringify(out, null, 2) : Object.entries(out).map(([k, v]) => `${k}: ${typeof v === "object" && v ? JSON.stringify(v) : v}`).join("\n"));
            return 0;
        }
        case "sync":
        case "pull":
        case "push": {
            const r = await runSync(cmd);
            if (values.json)
                console.log(JSON.stringify(r, null, 2));
            else if (!values.quiet)
                console.log(formatResult(r, cmd));
            else
                for (const c of r.conflicts)
                    process.stderr.write(`ownmem: conflict in ${c.path}, your copy kept as ${c.copyPath}\n`);
            return 0;
        }
        case "context": {
            const s = requireState();
            const agent = values.agent ?? process.env.OWNMEM_AGENT ?? soleAgent(s.agents);
            console.log(buildContext({ root: s.root, agent, maxBytes: maxBytes(values["max-bytes"]), lastSyncAt: s.lastSyncAt, version: s.baseVersion }));
            return 0;
        }
        case "install": {
            const tool = positionals[0];
            if (!tool || !isTool(tool))
                throw new UserError(`Usage: ownmem install ${TOOLS.join("|")}`);
            const s = requireState();
            const agent = values["agent-id"] ?? s.agents[tool]?.folder ?? deviceFolder(`${tool}-${s.host}`, toHex(randomBytes(4)));
            if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(agent))
                throw new UserError("--agent-id must be lowercase letters, digits and dashes.");
            const dir = seedAgentFolder(s.root, agent, tool, s.host);
            s.agents[tool] = { tool, folder: agent, installedAt: s.agents[tool]?.installedAt ?? Date.now() };
            saveState(s);
            const p = installTool(tool, { root: s.root, agent });
            console.log(`Installed for ${p.label} as agent ${agent}.`);
            console.log(`  hooks:        ${p.hooks} (SessionStart: sync + context; Stop: sync)`);
            console.log(`  instructions: ${p.instructions}`);
            console.log(`  memory dir:   ${dir}`);
            if (tool === "codex")
                console.log("  Codex will ask you to review and trust the new hooks the next time it starts.");
            try {
                const r = await runSync("sync");
                console.log(formatResult(r, "sync"));
            }
            catch (e) {
                console.log(`  (sync after install failed: ${e.message}; the next session will retry)`);
            }
            return 0;
        }
        case "uninstall": {
            const which = positionals[0];
            const tools = which === "all" ? [...TOOLS] : which && isTool(which) ? [which] : [];
            if (!tools.length)
                throw new UserError(`Usage: ownmem uninstall ${TOOLS.join("|")}|all`);
            const s = loadState();
            for (const t of tools) {
                const p = uninstallTool(t);
                if (s?.agents[t])
                    delete s.agents[t];
                console.log(`Removed ownmem hooks and instructions for ${p.label} (${p.hooks}, ${p.instructions}). Memories were kept.`);
            }
            if (s)
                saveState(s);
            return 0;
        }
        case "hook":
            return hook(positionals[0], values);
        default:
            throw new UserError(`Unknown command "${cmd}". Run: ownmem help`);
    }
}
function soleAgent(agents) {
    const list = Object.values(agents);
    return list.length === 1 ? list[0].folder : undefined;
}
function maxBytes(v) {
    const n = v ? Number(v) : DEFAULT_MAX_BYTES;
    if (!Number.isFinite(n) || n < 1000)
        throw new UserError("--max-bytes must be a number ≥ 1000.");
    return n;
}
/** Hooks must never break the agent: every failure is reported on stderr and exit code is 0. */
async function hook(kind, values) {
    const agent = typeof values.agent === "string" ? values.agent : undefined;
    const timeoutMs = Number(values.timeout ?? 25) * 1000;
    let syncError;
    try {
        await Promise.race([
            runSync("sync"),
            new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out after ${timeoutMs / 1000} s`)), timeoutMs).unref()),
        ]).then((r) => {
            const res = r;
            for (const c of res.conflicts)
                process.stderr.write(`ownmem: conflict in ${c.path}, local copy kept as ${c.copyPath}\n`);
        });
    }
    catch (e) {
        syncError = e.message;
        process.stderr.write(`ownmem: sync skipped: ${syncError}\n`);
    }
    if (kind !== "session-start")
        return 0;
    try {
        const s = loadState();
        if (!s)
            return 0;
        const ctx = buildContext({ root: s.root, agent, lastSyncAt: s.lastSyncAt, version: s.baseVersion, offline: syncError });
        // Claude Code and Codex both read hookSpecificOutput.additionalContext on SessionStart.
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } }) + "\n");
    }
    catch (e) {
        process.stderr.write(`ownmem: context unavailable: ${e.message}\n`);
    }
    return 0;
}
main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    if (e instanceof UserError) {
        process.stderr.write(`ownmem: ${e.message}\n`);
        process.exit(e.exitCode);
    }
    process.stderr.write(`ownmem: ${e?.message ?? e}\n`);
    if (process.env.OWNMEM_DEBUG)
        console.error(e);
    process.exit(1);
});
/** Best effort: open the approval page in the default browser. */
function openBrowser(url) {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    try {
        spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => { }).unref();
    }
    catch { /* no browser */ }
}
