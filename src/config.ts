import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const regions = {
  na: { fleet: "https://fleet-api.prd.na.vn.cloud.tesla.com", auth: "https://fleet-auth.prd.vn.cloud.tesla.com", consent: "https://auth.tesla.com" },
  eu: { fleet: "https://fleet-api.prd.eu.vn.cloud.tesla.com", auth: "https://fleet-auth.prd.vn.cloud.tesla.com", consent: "https://auth.tesla.com" },
  cn: { fleet: "https://fleet-api.prd.cn.vn.cloud.tesla.cn", auth: "https://auth.tesla.cn", consent: "https://auth.tesla.cn" },
} as const;
export type Region = keyof typeof regions;

export class UserError extends Error {}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (lstatSync(path, { throwIfNoEntry: false })) {
      throw new UserError("Storage paths cannot use dangling symlinks.");
    }
    return join(canonical(dirname(path)), basename(path));
  }
}

function gitRoot(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    try {
      if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
    if (dirname(dir) === dir) return undefined;
  }
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

export function outsideGit(path: string): string {
  const absolute = resolve(path);
  const target = canonical(absolute);
  const roots = [gitRoot(process.cwd()), gitRoot(fileURLToPath(new URL("..", import.meta.url)))];
  if (roots.some(root => root && (within(absolute, root) || within(target, root))) ||
      gitRoot(target) || gitRoot(dirname(target))) {
    throw new UserError("Tesla storage must be outside the git working tree.");
  }
  return target;
}

function integer(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new UserError("Invalid wake limit or interval.");
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const dir = outsideGit(env.SUPER_EV_MCP_CONFIG_DIR ||
    join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "super-ev-mcp"));
  const region = env.TESLA_REGION ?? "na";
  if (region !== "na" && region !== "eu" && region !== "cn") {
    throw new UserError("TESLA_REGION must be na, eu, or cn.");
  }
  const proxyUrl = new URL(env.TESLA_PROXY_URL ?? "https://localhost:4443");
  if (proxyUrl.protocol !== "https:" || proxyUrl.href !== proxyUrl.origin + "/") {
    throw new UserError("TESLA_PROXY_URL must be an HTTPS origin.");
  }
  const redirect = new URL(env.TESLA_REDIRECT_URI ?? "http://localhost:9876/callback");
  if (redirect.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname) ||
      !redirect.port || redirect.search || redirect.hash || redirect.username || redirect.password) {
    throw new UserError("TESLA_REDIRECT_URI must be an HTTP localhost or loopback address with an explicit port and no query or fragment.");
  }
  const file = (name: string) => {
    const path = outsideGit(join(dir, name));
    if (path !== join(dir, name)) throw new UserError("Storage files cannot be symlinks.");
    return path;
  };
  return {
    dir, region: region as Region, redirect, proxyUrl,
    credentials: { id: env.TESLA_CLIENT_ID, secret: env.TESLA_CLIENT_SECRET },
    chinaCredentials: { id: env.TESLA_CN_CLIENT_ID, secret: env.TESLA_CN_CLIENT_SECRET },
    scopes: env.TESLA_SCOPES,
    proxyCA: env.TESLA_PROXY_CA_PATH,
    tokenFile: file("tokens.json"),
    keyFile: file("fleet-key.pem"),
    publicKeyFile: file("public-key.pem"),
    auditFile: file("audit.jsonl"),
    wakesPerHour: integer(env.TESLA_WAKES_PER_HOUR, 3, 0, 180),
    wakeIntervalMs: integer(env.TESLA_WAKE_INTERVAL_SECONDS, 60, 20, 3600) * 1000,
  };
}

export type Config = ReturnType<typeof loadConfig>;
export const publicKeyPath = "/.well-known/appspecific/com.tesla.3p.public-key.pem";
export const REQUEST_TIMEOUT_MS = 15000;

export function vinSuffix(vin: string): string;
export function vinSuffix(vin: string | null | undefined): string | null;
export function vinSuffix(vin: string | null | undefined): string | null {
  return vin == null ? null : vin.slice(-4);
}
