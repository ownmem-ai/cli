/**
 * ownmem — nest mode CLI. One end-to-end encrypted memory for every agent, no git.
 * Usage: ownmem <command> [options]   (ownmem help)
 */
import { parseArgs } from "node:util";
import fs from "node:fs";
import { targets, events, unsafeWrite, checkNest, writeSize } from "./nest.js";
import path from "node:path";
import { loginWithPassphrase, loginWithDeviceLink, unlockWithPassphrase, readPassphrase, readLine, unlockHint, hasPassphrase } from "./session.js";
import { VERSION, COMMANDS, commandHelp, mainHelp } from "./help.js";
import { scanDisk } from "./localfs.js";
import { encodeQR } from "qr";
import { spawn } from "node:child_process";
import { pendingSync, runSync, formatResult } from "./sync.js";
import { renderContext, DEFAULT_MAX_BYTES } from "./context.js";
import { installTool, uninstallTool, isTool, seedAgentFolder, toolStatus, nextSteps, TOOLS } from "./install.js";
import { deleteSecrets, loadSecrets, storeKind } from "./secrets.js";
import { clearState, configDir, defaultRoot, DEFAULT_SERVER, loadState, requireState, saveState, shortHost, UserError } from "./state.js";
import { deviceFolder } from "./core/layout.js";
import { randomBytes, toHex } from "./core/crypto.js";
import { HttpError } from "./api.js";
import { afterCommand, runUpdate, statusUpdateInfo } from "./update.js";
async function main(argv) {
    const [cmd0, ...rest] = argv;
    const cmd = cmd0 === "upgrade" ? "update" : cmd0;
    if (cmd === "help" || cmd === "--help" || cmd === "-h" || cmd === undefined) {
        const t = cmd === "help" ? rest.find((a) => !a.startsWith("-")) : undefined;
        const topic = t === "upgrade" ? "update" : t;
        if (topic && !COMMANDS[topic])
            throw new UserError(`Unknown command "${topic}". Run: ownmem help`);
        console.log(topic ? commandHelp(topic) : mainHelp());
        return 0;
    }
    if (COMMANDS[cmd] && rest.some((a) => a === "--help" || a === "-h")) {
        console.log(commandHelp(cmd));
        return 0;
    }
    if (cmd === "history") {
        console.log(JSON.stringify(await (await import("./history.js")).history(rest), null, 2));
        return 0;
    }
    const { values, positionals } = parseArgsOrExplain(cmd, {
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
            check: { type: "boolean" },
            verify: { type: "boolean" },
            json: { type: "boolean" },
            agent: { type: "string" },
            "agent-id": { type: "string" },
            tool: { type: "string" },
            "max-bytes": { type: "string" },
            timeout: { type: "string" },
            "allow-mass-delete": { type: "boolean" },
        },
    });
    if (values.verify && cmd !== "sync")
        throw new UserError("--verify requires ownmem sync");
    switch (cmd) {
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
                        console.log("Approve this computer from a browser where ownmem is open (signed in and unlocked).");
                        console.log("Open this link or scan the QR code (the part after # is a security fingerprint; keep the whole link):");
                        console.log(`\n  ${url}\n`);
                        try {
                            console.log(encodeQR(url, "term"));
                        }
                        catch { /* terminal without QR support */ }
                        console.log(`Code: ${code}  (the page shows it too; only if you type the address by hand, type this code there)\n`);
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
            if (!hasPassphrase(s))
                throw new UserError(`This account has no vault passphrase, so there is nothing to unlock with. ${unlockHint(s)}`);
            const passphrase = await readPassphrase("Vault passphrase: ", Boolean(values["passphrase-stdin"]));
            await unlockWithPassphrase(s, passphrase);
            console.log(`Unlocked. Key stored in: ${storeKind()}.`);
            return 0;
        }
        case "lock": {
            const s = requireState();
            await deleteSecrets(s.server, s.email);
            console.log("Locked: the vault key and session were removed from this machine. Files on disk were not touched.");
            console.log("Hooks can't sync until you unlock (sessions still start with the local copy).");
            console.log(`To unlock: ${unlockHint(s).replace(/^Run: /, "")}`);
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
        case "update":
            return runUpdate({ check: Boolean(values.check) });
        case "status": {
            const s = loadState();
            const tools = TOOLS.map((t) => toolStatus(t));
            const upd = await statusUpdateInfo();
            const versionCheck = [!upd.updateAvailable, `Version:      ${VERSION}${upd.updateAvailable ? ` — ${upd.latest} is available. Run: ownmem update`
                    : upd.disabled ? " (update check off)" : upd.checked ? " (latest)" : " (couldn't check for updates)"}`];
            const versionJson = { version: VERSION, latestVersion: upd.latest, updateAvailable: upd.updateAvailable };
            if (!s) {
                if (values.json)
                    console.log(JSON.stringify({ ...versionJson, loggedIn: false, tools }, null, 2));
                else
                    console.log([`ownmem ${VERSION}`, `${versionCheck[0] ? OK : WARN} ${versionCheck[1]}`, `${WARN} Logged in:    no — run: ownmem login`, "", ...formatTools(tools)].join("\n"));
                return 1;
            }
            const unlocked = Boolean(await loadSecrets(s.server, s.email).catch(() => null));
            const folder = path.join(s.root, "memories");
            const memoryFiles = scanDisk(s.root).files.size;
            const pending = unlocked ? await pendingSync() : null;
            const out = {
                ...versionJson, loggedIn: true, account: s.email, server: s.server, unlocked, keyStore: storeKind(),
                passphrase: hasPassphrase(s), folder, memoryFiles, pendingSync: pending, vaultVersion: s.baseVersion,
                lastSync: s.lastSyncAt ? new Date(s.lastSyncAt).toISOString() : null,
                device: s.device, agents: s.agents, config: configDir(),
                sizeBytes: s.sizeBytes ?? null, quotaBytes: s.quotaBytes ?? null, tools,
            };
            if (values.json) {
                console.log(JSON.stringify(out, null, 2));
                return 0;
            }
            const ago = s.lastSyncAt ? ` (${timeAgo(Date.now() - s.lastSyncAt)})` : "";
            const checks = [
                versionCheck,
                [true, `Logged in:    yes — ${s.email} on ${s.server}`],
                [unlocked, `Key:          ${unlocked ? `unlocked (${storeKind()})` : `LOCKED — ${unlockHint(s)}`}`],
                [true, `Local folder: ${folder} (${memoryFiles} memory file(s))`],
                [Boolean(s.lastSyncAt), `Last sync:    ${s.lastSyncAt ? new Date(s.lastSyncAt).toISOString() + ago : "never — run: ownmem sync"} — vault version ${s.baseVersion}`],
            ];
            const toolLines = formatTools(tools);
            const issues = checks.filter(([ok]) => !ok).length + tools.filter(toolNeedsAttention).length;
            console.log([
                `ownmem ${VERSION}`,
                `Local changes: ${pending === null ? "unknown" : pending ? "pending or skipped" : "none since last sync"}`,
                ...checks.map(([ok, l]) => `${ok ? OK : WARN} ${l}`),
                "",
                ...toolLines,
                "",
                issues ? `${WARN} ${issues} item(s) need attention (see above).` : `${OK} All set.`,
            ].join("\n"));
            return 0;
        }
        case "sync":
        case "pull":
        case "push": {
            const r = await runSync(cmd, { verify: values.verify, allowMassDelete: Boolean(values["allow-mass-delete"]) }).catch((e) => {
                if (!isNetworkError(e))
                    throw e;
                const s = loadState();
                const host = s ? new URL(s.server).host : "ownmem.ai";
                throw new UserError([
                    `couldn't reach ${host}, so the ${cmd} result is unconfirmed.`,
                    "Keep your local files and run ownmem sync --verify when the connection returns.",
                    `Retry later (ownmem ${cmd}). If you're behind a proxy or VPN, check that Node can reach ${host}`,
                    "(Node's fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY=1 is set, Node ≥ 22.21 / 24.5).",
                    `Details: ${e.message}`,
                ].join("\n"));
            });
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
            // write, not console.log: the cap covers every byte on stdout, including the final newline
            process.stdout.write(renderContext({ root: s.root, agent, maxBytes: maxBytes(values["max-bytes"]), lastSyncAt: s.lastSyncAt, version: s.baseVersion }, "text"));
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
            if (Object.entries(s.agents).some(([other, a]) => other !== tool && a.folder === agent))
                throw new UserError("Another agent owns this folder. Choose a separate --agent-id.");
            const dir = seedAgentFolder(s.root, agent, tool, s.host);
            s.agents[tool] = { tool, folder: agent, installedAt: s.agents[tool]?.installedAt ?? Date.now() };
            saveState(s);
            const p = installTool(tool, { root: s.root, agent });
            const st = toolStatus(tool);
            console.log(`\n${installHeadline(st)}\n`);
            console.log(`Installed for ${p.label} as agent ${agent}.`);
            console.log(`  hooks:        ${p.hooks} (SessionStart, PreToolUse, PostToolUse, Stop)`);
            console.log(`  instructions: ${p.instructions}`);
            console.log(`  memory dir:   ${dir}`);
            try {
                const r = await runSync("sync");
                console.log(formatResult(r, "sync"));
            }
            catch (e) {
                console.log(`  (sync after install failed: ${isNetworkError(e) ? `couldn't reach ${s.server}` : e.message}; your files are safe and the next session will retry)`);
            }
            for (const w of st.warnings)
                console.log(`  note: ${w}`);
            console.log(`\nNext step:\n${nextSteps(st).map((l) => `  ${l}`).join("\n")}`);
            if (st.tool === "codex" && !st.trusted)
                console.log(`\n${installHeadline(st)}`);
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
/** parseArgs, but an unknown/invalid option points at the command's --help instead of a bare Node error. */
function parseArgsOrExplain(cmd, config) {
    try {
        return parseArgs(config);
    }
    catch (e) {
        const msg = e.message.replace(/\. To specify a positional argument.*$/s, "").replace(/\s+$/, "");
        throw new UserError(`${msg}. Run: ownmem ${COMMANDS[cmd] ? `${cmd} --help` : "help"}`);
    }
}
function timeAgo(ms) {
    const m = Math.round(ms / 60000);
    if (m < 1)
        return "just now";
    if (m < 60)
        return `${m} min ago`;
    const h = Math.round(m / 60);
    return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}
const OK = "✅";
const WARN = "⚠️ ";
const NONE = "– ";
/** Installed but not working yet: hooks missing, Codex hooks not trusted, or a warning (e.g. hooks turned off). */
const toolNeedsAttention = (t) => t.hooks.length > 0 && (!t.configured || t.trusted === false || t.warnings.length > 0);
/** The one line install leads with: what state the agent is in right now. */
function installHeadline(st) {
    if (st.tool === "codex" && !st.trusted)
        return `${WARN} Installed — waiting for you to trust the hooks in Codex (/hooks)`;
    if (st.tool === "codex")
        return `${OK} Installed — hooks trusted; start a new Codex session`;
    return `${OK} Installed — start a new Claude Code session`;
}
function formatTools(tools) {
    const out = ["Agent hooks:"];
    const pad = "".padEnd(15);
    for (const t of tools) {
        if (!t.hooks.length) {
            out.push(`${NONE} ${t.label.padEnd(12)} not installed (ownmem install ${t.tool})`);
            continue;
        }
        const agents = [...new Set(t.hooks.map((h) => h.agent).filter(Boolean))].join(", ");
        const missing = events.filter((e) => !t.hooks.some((h) => h.event === e));
        out.push(`${toolNeedsAttention(t) ? WARN : OK} ${t.label.padEnd(12)} hooks in ${t.hooksFile}${agents ? ` (agent ${agents})` : ""}${missing.length ? ` — missing ${missing.join(", ")}; re-run: ownmem install ${t.tool}` : ""}`);
        if (t.tool === "codex") {
            const by = t.hooks.map((h) => `${h.event}: ${h.trust}`).join(", ");
            out.push(`${pad}trust: ${t.trusted ? "trusted" : "NOT TRUSTED"} (${by})`);
        }
        for (const w of t.warnings)
            out.push(`${pad}note: ${w}`);
        if (!missing.length)
            for (const l of nextSteps(t))
                out.push(`${pad}${l}`);
    }
    return out;
}
const isNetworkError = (e) => e instanceof HttpError && e.status === 0;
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
/** Only a targeted, unsafe or stale write may block. Other work stays available offline. */
async function hook(kind, values) {
    const agent = typeof values.agent === "string" ? values.agent : undefined;
    const timeoutMs = Number(values.timeout ?? (kind === "stop" ? 52 : kind === "post-write" ? 45 : 25)) * 1000;
    const pre = kind === "pre-write", post = kind === "post-write";
    let input = {};
    const state = loadState();
    if (!state)
        return 0;
    if (pre || post || kind === "stop") {
        try {
            if (!process.stdin.isTTY)
                input = JSON.parse(fs.readFileSync(0, "utf8")) ?? {};
        }
        catch { /* no payload */ }
    }
    const paths = targets(input, state.root);
    const deny = (message) => { console.error("ownmem: " + message); return 2; };
    if (pre || post) {
        if (!paths.length || !agent)
            return 0;
        const registered = state.agents?.[String(values.tool)]?.folder;
        if (registered && registered !== agent)
            return pre ? deny("Stale hook. Reinstall for this agent.") : 1;
        if (pre) {
            const problem = unsafeWrite(state.root, agent, paths) || writeSize(input, state.root, paths);
            if (problem)
                return deny(problem);
        }
    }
    else if (kind !== "session-start" && kind !== "stop")
        return 0;
    let syncError;
    let stale = false;
    let unconfirmed = false;
    const owner = JSON.stringify([agent, values.tool, input.session_id, input.tool_use_id]);
    try {
        await Promise.race([
            runSync(pre ? "pull" : "sync", {
                postHook: post,
                event: pre || post ? { phase: pre ? "pre" : "post", owner, paths } : undefined,
            }),
            new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out after ${timeoutMs / 1000} s`)), timeoutMs).unref()),
        ]).then((r) => {
            const res = r;
            unconfirmed = res.dirty || res.kept.length > 0 || res.skipped.length > 0;
            stale = pre && paths.some(p => res.disk.written.includes(p) || res.disk.deleted.includes(p) || res.conflicts.some(c => c.path === p));
            for (const warning of res.skipped.slice(0, 5))
                console.error("ownmem: skipped " + warning);
            if (res.massDeleteBlocked)
                console.error("ownmem: mass deletion held for review");
            for (const c of res.conflicts)
                process.stderr.write(`ownmem: conflict in ${c.path}, local copy kept as ${c.copyPath}\n`);
        });
    }
    catch (e) {
        syncError = e.message;
        process.stderr.write(`ownmem: sync skipped: ${syncError}\n`);
    }
    if (pre && (stale || syncError))
        return deny("Refresh failed or target changed. Re-read memory before retrying.");
    if (kind === "stop" && agent) {
        const issues = checkNest(scanDisk(state.root), agent);
        if (issues.length) {
            const reason = "ownmem layout (" + issues.length + "):\n" + issues.slice(0, 6).join("\n");
            console.error(reason);
            if (!input.stop_hook_active && values.tool === "claude")
                console.log(JSON.stringify({ decision: "block", reason }));
        }
    }
    if (kind !== "session-start") {
        if (!pre && (syncError || unconfirmed)) {
            console.error("ownmem: sync not confirmed. Keep the mirror and run ownmem sync --verify.");
            return 1;
        }
        return 0;
    }
    try {
        const s = loadState();
        if (!s)
            return 0;
        const cap = typeof values["max-bytes"] === "string" ? maxBytes(values["max-bytes"]) : DEFAULT_MAX_BYTES;
        // Claude Code and Codex both read hookSpecificOutput.additionalContext on SessionStart; the whole JSON line is capped.
        process.stdout.write(renderContext({ root: s.root, agent, maxBytes: cap, lastSyncAt: s.lastSyncAt, version: s.baseVersion, offline: syncError }, "hook"));
    }
    catch (e) {
        process.stderr.write(`ownmem: context unavailable: ${e.message}\n`);
    }
    return 0;
}
const argv = process.argv.slice(2);
main(argv).then((code) => {
    // "a new version is available" (stderr, interactive commands only — never in hooks or context output)
    const c = argv[0] === undefined || argv[0] === "--help" || argv[0] === "-h" ? "help" : argv[0];
    try {
        afterCommand(c, { quiet: argv.includes("--quiet") || argv.includes("-q") });
    }
    catch { /* never fail a command over this */ }
    process.exit(code);
}, (e) => {
    if (e instanceof UserError) {
        process.stderr.write(`ownmem: ${e.message}\n`);
        process.exit(e.exitCode);
    }
    if (isNetworkError(e)) {
        process.stderr.write(`ownmem: couldn't reach the ownmem server. Nothing on this machine was changed; check your connection or proxy and retry.\nDetails: ${e.message}\n`);
        process.exit(1);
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
