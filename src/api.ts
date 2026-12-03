/**
 * HTTP client for the ownmem vault API — the same endpoints the web client uses (ownmem-app/lib/http-api.ts):
 *   GET  /chat/api/vault/kdf?email=     salt + Argon2id params (public, enumeration-safe)
 *   POST /chat/api/auth/sign-in/email   Better Auth; "password" is the locally derived authKey (hex)
 *   GET  /chat/api/vault                wrapped DEK, KDF params, version, size, quota
 *   GET  /chat/api/vault/version        cheap version check
 *   GET  /chat/api/vault/blob?version=  encrypted blob
 *   PUT  /chat/api/vault/blob           encrypted blob, X-Base-Version (409 when the cloud moved), X-Vault-Proof
 *   POST /chat/api/vault/proof          register/confirm the vault proof (HKDF of the DEK; server keeps its hash)
 * Only ciphertext, the authKey and metadata ever cross this boundary.
 */
import type { KdfParams } from "./core/crypto.js";
import { VERSION } from "./version.js";

export class AuthError extends Error {
  constructor(msg = "Not signed in.") { super(msg); this.name = "AuthError"; }
}
export class ConflictError extends Error {
  constructor(public cloudVersion: number) { super("Cloud vault is newer."); this.name = "ConflictError"; }
}
export class QuotaError extends Error {
  constructor(public sizeBytes: number, public quotaBytes: number, msg: string) { super(msg); this.name = "QuotaError"; }
}
export class HttpError extends Error {
  constructor(public status: number, msg: string, public code?: string) { super(msg); this.name = "HttpError"; }
}

/**
 * The server refuses this CLI version (HTTP 426 + `x-ownmem-min-cli`). Single-line message: in a hook it ends up in
 * the "sync failed" note of the session context, so the agent can tell the user what to run.
 */
export class CliTooOldError extends HttpError {
  constructor(public minVersion: string | null) {
    super(426, `This ownmem CLI (${VERSION}) is too old for the server${minVersion ? ` (needs ${minVersion} or newer)` : ""}. Update it: ownmem update (or: npm install -g @ownmem/cli@latest).`, "cli_too_old");
    this.name = "CliTooOldError";
  }
}

/** Minimum version from a 426 answer: the `x-ownmem-min-cli` header, else `minVersion` in the JSON body. */
export async function minCliVersion(r: Response): Promise<string | null> {
  const ok = (v: unknown) => typeof v === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v) ? v : null;
  const h = ok(r.headers.get("x-ownmem-min-cli"));
  if (h) return h;
  try {
    const j = (await r.clone().json()) as { minVersion?: unknown; error?: { minVersion?: unknown } };
    return ok(j.error?.minVersion) ?? ok(j.minVersion);
  } catch {
    return null;
  }
}

export type CloudMeta = {
  version: number; sizeBytes: number; quotaBytes: number; tier?: string;
  wrappedDek: string; kdfSalt: string; kdfParams: KdfParams;
};
export type UploadResult = { version: number; sizeBytes: number; quotaBytes: number; etag?: string };

/** Full version in the user agent and its own header, so the server can ask for an update (see CliTooOldError). */
const UA = `ownmem-cli/${VERSION}`;

/** Minimal cookie jar: name → value, enough for Better Auth's session cookies. */
export function applySetCookies(jar: Record<string, string>, setCookies: string[]): Record<string, string> {
  const out = { ...jar };
  for (const sc of setCookies) {
    const [pair, ...attrs] = sc.split(";");
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    const expired = attrs.some((a) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a)) ||
      attrs.some((a) => { const m = a.match(/^\s*expires\s*=\s*(.+)$/i); return m ? Date.parse(m[1]) < Date.now() : false; });
    if (expired || value === "") delete out[name];
    else out[name] = value;
  }
  return out;
}

export class VaultClient {
  readonly origin: string;
  constructor(server: string, public cookies: Record<string, string> = {}, private timeoutMs = 30_000) {
    this.origin = new URL(server).origin;
  }

  private url(p: string) { return `${this.origin}/chat${p}`; }

  private cookieHeader(): Record<string, string> {
    const c = Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join("; ");
    return c ? { cookie: c } : {};
  }

  private async req(p: string, init: RequestInit = {}): Promise<Response> {
    const headers = { "user-agent": UA, "x-ownmem-cli-version": VERSION, ...this.cookieHeader(), ...(init.headers as Record<string, string> | undefined) };
    let r: Response;
    try {
      r = await fetch(this.url(p), { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      const why = [(e as Error).message, cause?.code ?? cause?.message].filter(Boolean).join(": ");
      throw new HttpError(0, `Network error talking to ${this.origin}: ${why}`);
    }
    const sc = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [];
    if (sc.length) this.cookies = applySetCookies(this.cookies, sc);
    if (r.status === 426) throw new CliTooOldError(await minCliVersion(r));
    return r;
  }

  private static async err(r: Response): Promise<{ code: string; message: string; [k: string]: unknown }> {
    try {
      const j = (await r.json()) as { error?: { code: string; message: string }; message?: string; code?: string };
      if (j.error) return j.error;
      return { code: String(j.code ?? r.status), message: String(j.message ?? r.statusText) };
    } catch {
      return { code: String(r.status), message: r.statusText || `HTTP ${r.status}` };
    }
  }

  private async json<T>(p: string, init?: RequestInit): Promise<T> {
    const r = await this.req(p, init);
    if (!r.ok) {
      const e = await VaultClient.err(r);
      if (r.status === 401) throw new AuthError(e.message);
      throw new HttpError(r.status, e.message);
    }
    return r.json() as Promise<T>;
  }

  kdf(email: string): Promise<{ kdfSalt: string; kdfParams: KdfParams }> {
    return this.json(`/api/vault/kdf?email=${encodeURIComponent(email.trim().toLowerCase())}`);
  }

  /** Better Auth email sign-in. The Origin header is the app's own origin (Better Auth CSRF check). */
  async signIn(email: string, authKey: string): Promise<void> {
    const r = await this.req("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: this.origin },
      body: JSON.stringify({ email: email.trim().toLowerCase(), password: authKey }),
    });
    if (r.status === 401) throw new AuthError("Wrong email or passphrase. Signed up with an email code or Google? Add a passphrase first: https://ownmem.ai/chat → Settings → Security.");
    if (r.status === 429) throw new HttpError(429, "Too many sign-in attempts. Wait a minute and retry.");
    if (!r.ok) throw new HttpError(r.status, (await VaultClient.err(r)).message || "Sign-in failed");
    if (!Object.keys(this.cookies).some((k) => k.includes("session_token"))) throw new HttpError(500, "Sign-in returned no session cookie.");
  }

  getMeta(): Promise<CloudMeta> { return this.json("/api/vault"); }

  /** Signed-in account's email (Better Auth session). */
  async sessionEmail(): Promise<string | null> {
    const r = await this.req("/api/auth/get-session");
    if (!r.ok) return null;
    const j = (await r.json().catch(() => null)) as { user?: { email?: string } } | null;
    return j?.user?.email ?? null;
  }

  /** Device link (no session needed): ask a browser that holds the vault to approve this CLI. */
  /** v2 (hybrid ECDH P-256 + ML-KEM-768). The server echoes `v`; an older server that doesn't is refused (no fallback to v1). */
  createCliLink(pub: string, kemPub: string, label: string, pollHash: string): Promise<{ id: string; expiresAt: number; v?: number }> {
    return this.json("/api/devices/link", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "cli", v: 2, pub, kemPub, label, pollHash }) });
  }
  pollCliLink(id: string, poll: string): Promise<{ status: "pending" | "approved" | "denied" | "expired"; v?: number; approverPub?: string; kemCt?: string; ciphertext?: string; sessionCookie?: string }> {
    return this.json(`/api/devices/link/${encodeURIComponent(id)}?poll=${encodeURIComponent(poll)}`);
  }

  async getVersion(): Promise<number> { return (await this.json<{ version: number }>("/api/vault/version")).version; }

  async download(version: number): Promise<Uint8Array> {
    const r = await this.req(`/api/vault/blob?version=${version}`);
    if (r.status === 401) throw new AuthError((await VaultClient.err(r)).message);
    if (!r.ok) throw new HttpError(r.status, (await VaultClient.err(r)).message);
    return new Uint8Array(await r.arrayBuffer());
  }

  /**
   * Register (first time: with the passphrase-derived authKey) or confirm the vault proof. Servers from before
   * the vault proof answer 404; that's fine (nothing to register).
   */
  async registerProof(proof: string, authKey?: string): Promise<void> {
    const r = await this.req("/api/vault/proof", {
      method: "POST",
      headers: { "content-type": "application/json", origin: this.origin },
      body: JSON.stringify({ proof, ...(authKey ? { authKey } : {}) }),
    });
    if (r.status === 404) return;
    if (r.status === 401) throw new AuthError((await VaultClient.err(r)).message);
    if (!r.ok) { const e = await VaultClient.err(r); throw new HttpError(r.status, e.message, e.code); }
  }

  /** `proof` = vault proof; the server refuses to overwrite the vault without it. */
  async upload(blob: Uint8Array, baseVersion: number, proof?: string): Promise<UploadResult> {
    const r = await this.req("/api/vault/blob", {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "x-base-version": String(baseVersion), origin: this.origin, ...(proof ? { "x-vault-proof": proof } : {}) },
      body: blob as BodyInit,
    });
    if (r.status === 409) throw new ConflictError(Number((await VaultClient.err(r)).cloudVersion ?? -1));
    if (r.status === 413) {
      const e = await VaultClient.err(r);
      throw new QuotaError(Number(e.sizeBytes ?? blob.length), Number(e.quotaBytes ?? 0), e.message);
    }
    if (r.status === 401) throw new AuthError((await VaultClient.err(r)).message);
    if (!r.ok) { const e = await VaultClient.err(r); throw new HttpError(r.status, e.message, e.code); }
    return r.json() as Promise<UploadResult>;
  }
}
