import { generateKeyPairSync } from "node:crypto";
import { lstatSync } from "node:fs";
import { chmod, link, mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { credentials, exchange, tokenUrl } from "./auth.js";
import { type Config, type Region, outsideGit, publicKeyPath, regions, UserError } from "./config.js";
import { HttpError, jsonRequest } from "./fleet.js";

const partnerScope = "openid vehicle_device_data vehicle_cmds vehicle_charging_cmds vehicle_location";

export async function partnerRegister(config: Config, domain: string, dryRun: boolean,
  checkOnly = false, print = console.log, request = fetch) {
  if (domain.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain)) {
    throw new UserError("Specify a DNS domain without a scheme or path using --domain.");
  }
  const targets = Object.keys(regions) as Region[];
  const hasChina = !!(config.chinaCredentials.id || config.chinaCredentials.secret);
  const hasGlobal = !!(config.credentials.id || config.credentials.secret);
  if (!dryRun) {
    if (hasGlobal || !hasChina) credentials(config, "na");
    if (hasChina) credentials(config, "cn");
  }
  for (const region of targets) {
    const { fleet } = regions[region];
    const register = fleet + "/api/1/partner_accounts";
    const check = register + "/public_key?" + new URLSearchParams({ domain }).toString();
    if (dryRun) {
      print(`[${region.toUpperCase()}] POST ${tokenUrl(region)} (grant_type=client_credentials, audience=${fleet}, scope=${partnerScope})`);
      if (!checkOnly) print(`POST ${register} (domain=${domain})`);
      print(`GET ${check}`);
      continue;
    }
    if (region === "cn" ? !hasChina : !hasGlobal) {
      print(`[${region.toUpperCase()}] No developer app credentials for this region. Skipped.`);
      continue;
    }
    const { id, secret } = credentials(config, region);
    const { access_token } = z.object({ access_token: z.string().min(1) }).parse(await exchange(region,
      new URLSearchParams({ grant_type: "client_credentials", audience: fleet, scope: partnerScope,
        client_id: id, client_secret: secret }), request));
    if (!checkOnly) {
      try {
        await jsonRequest(register, access_token, { domain }, request);
      } catch (error) {
        // Tesla can already have a registration from a previous attempt.
        if (!(error instanceof HttpError && error.status === 409)) throw error;
      }
    }
    await jsonRequest(check, access_token, undefined, request);
    print(`[${region.toUpperCase()}] Public key check passed.`);
  }
}

export async function keygen(config: Config, force = false) {
  for (const path of [config.dir, config.keyFile, config.publicKeyFile]) {
    if (outsideGit(path) !== path) throw new UserError("Key storage cannot use symlinks.");
  }
  if (dirname(config.keyFile) !== config.dir || dirname(config.publicKeyFile) !== config.dir) {
    throw new UserError("Key files must be in the private config directory.");
  }
  await mkdir(config.dir, { recursive: true, mode: 0o700 });
  await chmod(config.dir, 0o700);
  const keys = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "sec1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const stagingDir = join(config.dir, ".keygen");
  await mkdir(stagingDir, { mode: 0o700 });
  const privateKey = join(stagingDir, "private.pem");
  const publicKey = join(stagingDir, "public.pem");
  try {
    await writeFile(privateKey, keys.privateKey, { mode: 0o600 });
    await chmod(privateKey, 0o600);
    await writeFile(publicKey, keys.publicKey, { mode: 0o644 });
    if (force) {
      for (const path of [config.keyFile, config.publicKeyFile]) {
        const existing = lstatSync(path, { throwIfNoEntry: false });
        if (existing && !existing.isFile()) throw new UserError("Key files must be regular files.");
      }
      await rename(publicKey, config.publicKeyFile);
      await rename(privateKey, config.keyFile);
    } else {
      try {
        await link(privateKey, config.keyFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new UserError("A private key already exists. Use --force to replace the key pair.");
        }
        throw error;
      }
      try {
        await link(publicKey, config.publicKeyFile);
      } catch (error) {
        await unlink(config.keyFile);
        throw error;
      }
    }
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
  return { path: config.publicKeyFile, hostAt: "https://<your-domain>" + publicKeyPath };
}
