import { VERSION } from "./version.js";
export class AuthError extends Error {
    constructor(msg = "Not signed in.") { super(msg); this.name = "AuthError"; }
}
export class ConflictError extends Error {
    cloudVersion;
    constructor(cloudVersion) {
        super("Cloud vault is newer.");
        this.cloudVersion = cloudVersion;
        this.name = "ConflictError";
    }
}
export class QuotaError extends Error {
    sizeBytes;
    quotaBytes;
    constructor(sizeBytes, quotaBytes, msg) {
        super(msg);
        this.sizeBytes = sizeBytes;
        this.quotaBytes = quotaBytes;
        this.name = "QuotaError";
    }
}
export class HttpError extends Error {
    status;
    code;
    constructor(status, msg, code) {
        super(msg);
        this.status = status;
        this.code = code;
        this.name = "HttpError";
    }
}
/**
 * The server refuses this CLI version (HTTP 426 + `x-ownmem-min-cli`). Single-line message: in a hook it ends up in
 * the "sync failed" note of the session context, so the agent can tell the user what to run.
 */
export class CliTooOldError extends HttpError {
    minVersion;
    constructor(minVersion) {
        super(426, `This ownmem CLI (${VERSION}) is too old for the server${minVersion ? ` (needs ${minVersion} or newer)` : ""}. Update it: ownmem update (or: npm install -g @ownmem/cli@latest).`, "cli_too_old");
        this.minVersion = minVersion;
        this.name = "CliTooOldError";
    }
}
/** Minimum version from a 426 answer: the `x-ownmem-min-cli` header, else `minVersion` in the JSON body. */
export async function minCliVersion(r) {
    const ok = (v) => typeof v === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v) ? v : null;
    const h = ok(r.headers.get("x-ownmem-min-cli"));
    if (h)
        return h;
    try {
        const j = (await r.clone().json());
        return ok(j.error?.minVersion) ?? ok(j.minVersion);
    }
    catch {
        return null;
    }
}
/** Full version in the user agent and its own header, so the server can ask for an update (see CliTooOldError). */
const UA = `ownmem-cli/${VERSION}`;
/** Minimal cookie jar: name → value, enough for Better Auth's session cookies. */
export function applySetCookies(jar, setCookies) {
    const out = { ...jar };
    for (const sc of setCookies) {
        const [pair, ...attrs] = sc.split(";");
        const i = pair.indexOf("=");
        if (i <= 0)
            continue;
        const name = pair.slice(0, i).trim();
        const value = pair.slice(i + 1).trim();
        const expired = attrs.some((a) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a)) ||
            attrs.some((a) => { const m = a.match(/^\s*expires\s*=\s*(.+)$/i); return m ? Date.parse(m[1]) < Date.now() : false; });
        if (expired || value === "")
            delete out[name];
        else
            out[name] = value;
    }
    return out;
}
export class VaultClient {
    cookies;
    timeoutMs;
    origin;
    constructor(server, cookies = {}, timeoutMs = 30_000) {
        this.cookies = cookies;
        this.timeoutMs = timeoutMs;
        this.origin = new URL(server).origin;
    }
    url(p) { return `${this.origin}/chat${p}`; }
    cookieHeader() {
        const c = Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join("; ");
        return c ? { cookie: c } : {};
    }
    async req(p, init = {}) {
        const headers = { "user-agent": UA, "x-ownmem-cli-version": VERSION, ...this.cookieHeader(), ...init.headers };
        let r;
        try {
            r = await fetch(this.url(p), { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs) });
        }
        catch (e) {
            const cause = e.cause;
            const why = [e.message, cause?.code ?? cause?.message].filter(Boolean).join(": ");
            throw new HttpError(0, `Network error talking to ${this.origin}: ${why}`);
        }
        const sc = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [];
        if (sc.length)
            this.cookies = applySetCookies(this.cookies, sc);
        if (r.status === 426)
            throw new CliTooOldError(await minCliVersion(r));
        return r;
    }
    static async err(r) {
        try {
            const j = (await r.json());
            if (j.error)
                return j.error;
            return { code: String(j.code ?? r.status), message: String(j.message ?? r.statusText) };
        }
        catch {
            return { code: String(r.status), message: r.statusText || `HTTP ${r.status}` };
        }
    }
    async json(p, init) {
        const r = await this.req(p, init);
        if (!r.ok) {
            const e = await VaultClient.err(r);
            if (r.status === 401)
                throw new AuthError(e.message);
            throw new HttpError(r.status, e.message);
        }
        return r.json();
    }
    kdf(email) {
        return this.json(`/api/vault/kdf?email=${encodeURIComponent(email.trim().toLowerCase())}`);
    }
    /** Better Auth email sign-in. The Origin header is the app's own origin (Better Auth CSRF check). */
    async signIn(email, authKey) {
        const r = await this.req("/api/auth/sign-in/email", {
            method: "POST",
            headers: { "content-type": "application/json", origin: this.origin },
            body: JSON.stringify({ email: email.trim().toLowerCase(), password: authKey }),
        });
        if (r.status === 401)
            throw new AuthError("Wrong email or passphrase. Signed up with an email code or Google? Add a passphrase first: https://ownmem.ai/chat → Settings → Security.");
        if (r.status === 429)
            throw new HttpError(429, "Too many sign-in attempts. Wait a minute and retry.");
        if (!r.ok)
            throw new HttpError(r.status, (await VaultClient.err(r)).message || "Sign-in failed");
        if (!Object.keys(this.cookies).some((k) => k.includes("session_token")))
            throw new HttpError(500, "Sign-in returned no session cookie.");
    }
    getMeta() { return this.json("/api/vault"); }
    /** Signed-in account's email (Better Auth session). */
    async sessionEmail() {
        const r = await this.req("/api/auth/get-session");
        if (!r.ok)
            return null;
        const j = (await r.json().catch(() => null));
        return j?.user?.email ?? null;
    }
    /** Device link (no session needed): ask a browser that holds the vault to approve this CLI. */
    /** v2 (hybrid ECDH P-256 + ML-KEM-768). The server echoes `v`; an older server that doesn't is refused (no fallback to v1). */
    createCliLink(pub, kemPub, label, pollHash) {
        return this.json("/api/devices/link", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "cli", v: 2, pub, kemPub, label, pollHash }) });
    }
    pollCliLink(id, poll) {
        return this.json(`/api/devices/link/${encodeURIComponent(id)}?poll=${encodeURIComponent(poll)}`);
    }
    async getVersion() { return (await this.json("/api/vault/version")).version; }
    async download(version) {
        const r = await this.req(`/api/vault/blob?version=${version}`);
        if (r.status === 401)
            throw new AuthError((await VaultClient.err(r)).message);
        if (!r.ok)
            throw new HttpError(r.status, (await VaultClient.err(r)).message);
        return new Uint8Array(await r.arrayBuffer());
    }
    /**
     * Register (first time: with the passphrase-derived authKey) or confirm the vault proof. Servers from before
     * the vault proof answer 404; that's fine (nothing to register).
     */
    async registerProof(proof, authKey) {
        const r = await this.req("/api/vault/proof", {
            method: "POST",
            headers: { "content-type": "application/json", origin: this.origin },
            body: JSON.stringify({ proof, ...(authKey ? { authKey } : {}) }),
        });
        if (r.status === 404)
            return;
        if (r.status === 401)
            throw new AuthError((await VaultClient.err(r)).message);
        if (!r.ok) {
            const e = await VaultClient.err(r);
            throw new HttpError(r.status, e.message, e.code);
        }
    }
    /** `proof` = vault proof; the server refuses to overwrite the vault without it. */
    async upload(blob, baseVersion, proof) {
        const r = await this.req("/api/vault/blob", {
            method: "PUT",
            headers: { "content-type": "application/octet-stream", "x-base-version": String(baseVersion), origin: this.origin, ...(proof ? { "x-vault-proof": proof } : {}) },
            body: blob,
        });
        if (r.status === 409)
            throw new ConflictError(Number((await VaultClient.err(r)).cloudVersion ?? -1));
        if (r.status === 413) {
            const e = await VaultClient.err(r);
            throw new QuotaError(Number(e.sizeBytes ?? blob.length), Number(e.quotaBytes ?? 0), e.message);
        }
        if (r.status === 401)
            throw new AuthError((await VaultClient.err(r)).message);
        if (!r.ok) {
            const e = await VaultClient.err(r);
            throw new HttpError(r.status, e.message, e.code);
        }
        return r.json();
    }
}
