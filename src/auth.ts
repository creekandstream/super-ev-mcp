import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { z } from "zod";
import { type Config, type Region, outsideGit, regions, REQUEST_TIMEOUT_MS, UserError } from "./config.js";

export const defaultScopes = ["openid", "offline_access", "vehicle_device_data", "vehicle_cmds",
  "vehicle_charging_cmds", "vehicle_location"];

export function authorization(config: Config) {
  const scopes = config.scopes?.trim().split(/\s+/) ?? defaultScopes;
  if (scopes.some(scope => !defaultScopes.includes(scope)) ||
      !scopes.includes("openid") || !scopes.includes("offline_access")) {
    throw new UserError("TESLA_SCOPES must include openid and offline_access and use only supported vehicle scopes.");
  }
  const { id } = credentials(config);
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL("/oauth2/v3/authorize", regions[config.region].consent);
  url.search = new URLSearchParams({
    response_type: "code", client_id: id, redirect_uri: config.redirect.href,
    scope: [...new Set(scopes)].join(" "), state, code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();
  return { url, state, verifier };
}

export function credentials(config: Config, region = config.region) {
  const { id, secret } = region === "cn" ? config.chinaCredentials : config.credentials;
  if (!id || !secret) throw new UserError("Set Tesla developer app credentials for the selected region.");
  return { id, secret };
}

export function tokenUrl(region: Region): string {
  return regions[region].auth + "/oauth2/v3/token";
}

export async function exchange(region: Region, body: URLSearchParams, request = fetch): Promise<unknown> {
  let response: Response;
  try {
    response = await request(tokenUrl(region), {
      method: "POST", body, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new UserError("Tesla authentication could not be reached.");
  }
  if (!response.ok) {
    throw new UserError(`Tesla authentication failed (HTTP ${response.status}). Check credentials or run login again.`);
  }
  return response.json();
}

const stored = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1),
  expires_at: z.number(), region: z.enum(["na", "eu", "cn"]), client_id: z.string(),
});
const issued = stored.pick({ access_token: true, refresh_token: true })
  .extend({ expires_in: z.number().positive() });
type Tokens = z.infer<typeof stored>;

async function save(path: string, tokens: Tokens) {
  if (outsideGit(path) !== path) throw new UserError("Token storage cannot use symlinks.");
  const temporary = path + "." + randomBytes(12).toString("hex");
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(tokens));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

// The lock also covers separate stdio processes and CLI login using the same config.
async function withTokenLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + ".lock";
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt >= 200) throw new UserError("Token store is busy. If all Super EV MCP processes have stopped, remove tokens.json.lock and retry.");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { recursive: true });
  }
}

export class TokenStore {
  private inFlight?: Promise<string>;

  constructor(private config: Config, private request = fetch) {}

  accessToken(): Promise<string> {
    this.inFlight ??= withTokenLock(this.config.tokenFile, async () => {
      const { id } = credentials(this.config);
      const file = await open(this.config.tokenFile, constants.O_RDONLY | constants.O_NOFOLLOW)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") throw new UserError("Run super-ev-mcp login first.");
          throw error;
        });
      let tokens: Tokens;
      try {
        if ((await file.stat()).mode & 0o077) throw new UserError("Set tokens.json permissions to 0600.");
        tokens = stored.parse(JSON.parse(await file.readFile("utf8")));
      } finally {
        await file.close();
      }
      if (tokens.region !== this.config.region || tokens.client_id !== id) {
        throw new UserError("Stored login belongs to a different region or application. Run login again.");
      }
      if (tokens.expires_at > Date.now() + 60000) return tokens.access_token;
      return (await this.redeem({
        grant_type: "refresh_token", client_id: id, refresh_token: tokens.refresh_token,
      })).access_token;
    }).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  async login(code: string, verifier: string): Promise<void> {
    const { id, secret } = credentials(this.config);
    await withTokenLock(this.config.tokenFile, () => this.redeem({
      grant_type: "authorization_code", client_id: id, client_secret: secret,
      audience: regions[this.config.region].fleet, redirect_uri: this.config.redirect.href,
      code, code_verifier: verifier,
    }));
  }

  private async redeem(fields: Record<string, string>): Promise<Tokens> {
    const { access_token, refresh_token, expires_in } = issued.parse(
      await exchange(this.config.region, new URLSearchParams(fields), this.request),
    );
    const tokens = { access_token, refresh_token, expires_at: Date.now() + expires_in * 1000,
      region: this.config.region, client_id: fields.client_id };
    await save(this.config.tokenFile, tokens);
    return tokens;
  }
}

export async function startLogin(config: Config, store: TokenStore) {
  const { url, state, verifier } = authorization(config);
  let finish!: (code: string | null) => void;
  const callback = new Promise<string | null>(resolve => { finish = resolve; });
  const server = createServer((request, response) => {
    let incoming: URL;
    try {
      incoming = new URL(request.url ?? "/", config.redirect);
    } catch {
      response.writeHead(400).end("Invalid authorization callback.");
      return;
    }
    const supplied = Buffer.from(incoming.searchParams.get("state") ?? "");
    const expected = Buffer.from(state);
    const valid = request.method === "GET" && incoming.origin === config.redirect.origin &&
      incoming.pathname === config.redirect.pathname && supplied.length === expected.length &&
      timingSafeEqual(supplied, expected);
    if (!valid) {
      response.writeHead(400).end("Invalid authorization callback.");
      return;
    }
    response.writeHead(200, { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Type": "text/plain" })
      .end("Authorization response received. Return to Super EV MCP.");
    finish(incoming.searchParams.get("code"));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(config.redirect.port), config.redirect.hostname.replace(/[\[\]]/g, ""), resolve);
  });
  const timeout = setTimeout(() => finish(null), 300000);
  const done = callback.then(async code => {
    if (!code) throw new UserError("Tesla login was cancelled, rejected, or timed out.");
    await store.login(code, verifier);
  }).finally(() => {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
  });
  return { url, done, cancel: () => finish(null) };
}
