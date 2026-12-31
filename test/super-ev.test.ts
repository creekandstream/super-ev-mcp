import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { authorization, defaultScopes, TokenStore } from "../src/auth.js";
import { loadConfig, regions, REQUEST_TIMEOUT_MS, type Config } from "../src/config.js";
import { Fleet, HttpError } from "../src/fleet.js";
import { navigationAddress } from "../src/navigation.js";
import { audit, createServer } from "../src/server.js";
import { keygen, partnerRegister } from "../src/setup.js";

const partnerScope = "openid vehicle_device_data vehicle_cmds vehicle_charging_cmds vehicle_location";
const vin = "X".repeat(13) + "0001";
let dir: string;
let config: Config;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "super-ev-test-"));
  config = loadConfig({ SUPER_EV_MCP_CONFIG_DIR: dir,
    TESLA_CLIENT_ID: "placeholder-id", TESLA_CLIENT_SECRET: "placeholder-secret" });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const tokenProvider = { accessToken: async () => "placeholder-access" };

function mockFleet(respond: (url: URL, init?: RequestInit) => unknown) {
  const request = vi.fn(async (url: string, init?: RequestInit) =>
    Response.json({ response: respond(new URL(url), init) }));
  const send = vi.fn(async () => ({ result: true }));
  const pause = vi.fn(async () => {});
  return { request, send, pause, fleet: new Fleet(config, tokenProvider, request as typeof fetch, send, pause) };
}

test("requests just the default vehicle scopes with S256 PKCE and state", () => {
  const login = authorization(config);
  expect(login.url.origin).toBe("https://auth.tesla.com");
  expect(login.url.searchParams.get("scope")).toBe(defaultScopes.join(" "));
  expect(login.url.searchParams.get("state")).toBe(login.state);
  expect(login.url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(login.url.searchParams.get("code_challenge"))
    .toBe(createHash("sha256").update(login.verifier).digest("base64url"));
  expect(authorization(config).state).not.toBe(login.state);
  expect(() => authorization({ ...config, scopes: "openid offline_access user_data" })).toThrow();
});

test("persists rotation by atomic replacement before releasing concurrent callers", async () => {
  await writeFile(config.tokenFile, JSON.stringify({ access_token: "old-access",
    refresh_token: "old-refresh", expires_at: 0, region: "na", client_id: "placeholder-id" }), { mode: 0o600 });
  const before = await stat(config.tokenFile);
  const request = vi.fn(async (_url: string, init?: RequestInit) => {
    expect((init?.body as URLSearchParams).get("refresh_token")).toBe("old-refresh");
    return Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 });
  });
  const store = new TokenStore(config, request as typeof fetch);
  const secondStore = new TokenStore(config, request as typeof fetch);
  const first = store.accessToken();
  expect(first).toBe(store.accessToken());
  await expect(Promise.all([first, secondStore.accessToken()])).resolves.toEqual(["new-access", "new-access"]);
  expect(request).toHaveBeenCalledTimes(1);
  const after = await stat(config.tokenFile);
  expect(after.ino).not.toBe(before.ino);
  expect(after.mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(config.tokenFile, "utf8")).refresh_token).toBe("new-refresh");
  expect(await readdir(dir)).toEqual(["tokens.json"]);
});

test("prints a secret-free plan for each region without making requests", async () => {
  const print = vi.fn();
  const request = vi.fn<typeof fetch>();
  await partnerRegister(config, "example.com", true, false, print, request);
  expect(request).not.toHaveBeenCalled();
  const output = print.mock.calls.flat().join("\n");
  for (const { fleet, auth } of Object.values(regions)) {
    expect(output).toContain(
      `POST ${auth}/oauth2/v3/token (grant_type=client_credentials, audience=${fleet}, scope=${partnerScope})`);
    expect(output).toContain(`POST ${fleet}/api/1/partner_accounts`);
    expect(output).toContain(`GET ${fleet}/api/1/partner_accounts/public_key?domain=example.com`);
  }
  expect(output).not.toContain("placeholder-");
});

test("requests the partner scopes for each public key check", async () => {
  const request = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith("/oauth2/v3/token")) {
      expect(init?.method).toBe("POST");
      const body = init?.body as URLSearchParams;
      expect(body.get("grant_type")).toBe("client_credentials");
      expect(body.get("scope")).toBe(partnerScope);
      return Response.json({ access_token: "placeholder-access" });
    }
    expect(String(url)).toMatch(/\/partner_accounts\/public_key\?domain=example\.com$/);
    return Response.json({ response: {} });
  });
  await partnerRegister(config, "example.com", false, true, vi.fn(), request);
  expect(request).toHaveBeenCalledTimes(4);
});

test("reads cached data while asleep and projects out vehicle and location details", async () => {
  const { fleet, request } = mockFleet(url => url.pathname.endsWith("/vehicle_data_cached")
    ? { vin, charge_state: { battery_level: 72, timestamp: 123, home: "private" },
      drive_state: { latitude: 0, longitude: 0 } }
    : { state: "asleep" });
  await expect(fleet.status(vin)).resolves.toEqual({
    vehicle: "0001", state: "asleep", source: "cached", data: { charge_state: { battery_level: 72, timestamp: 123 } },
  });
  expect(request.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    `/api/1/vehicles/${vin}`, `/api/1/vehicles/${vin}/vehicle_data_cached`,
  ]);
});

test("requires wake consent for live reads and rate-limits repeated wake attempts", async () => {
  const { fleet, request, pause } = mockFleet(url => url.pathname.endsWith("/vehicle_data")
    ? {} : { state: url.pathname.endsWith("/wake_up") ? "online" : "asleep" });
  await expect(fleet.live(vin, undefined)).rejects.toThrow("wake: true");
  expect(request).toHaveBeenCalledTimes(1);
  await expect(fleet.live(vin, true)).resolves.toMatchObject({ source: "live" });
  await expect(fleet.live(vin, true)).rejects.toThrow("wake rate limit");
  expect(request.mock.calls.filter(([url]) => url.endsWith("/wake_up"))).toHaveLength(1);
  expect(pause).not.toHaveBeenCalled();
});

test("backs off after a wake until vehicle status reports online", async () => {
  let statusCalls = 0;
  const { fleet, pause } = mockFleet(url => {
    if (url.pathname.endsWith(vin)) return { state: ++statusCalls >= 3 ? "online" : "asleep" };
    return {};
  });
  await expect(fleet.live(vin, true)).resolves.toMatchObject({ source: "live" });
  expect(pause.mock.calls).toEqual([[2000], [4000]]);
});

test.each([
  [false, true, "not paired"],
  [true, false, "signed protocol"],
])("blocks commands unless pairing and signed protocol are reported", async (paired, supported, message) => {
  const { fleet, request, send } = mockFleet(() => ({
    key_paired_vins: paired ? [vin] : [],
    vehicle_info: { [vin]: { vehicle_command_protocol_required: supported } },
  }));
  await expect(fleet.command(vin, "door_lock", {})).rejects.toThrow(message);
  expect(request).toHaveBeenCalledTimes(1);
  expect(JSON.parse(request.mock.calls[0][1]?.body as string)).toEqual({ vins: [vin] });
  expect(send).not.toHaveBeenCalled();
});

test("sends a gated command once and reports an uncertain timeout", async () => {
  const { fleet, send } = mockFleet(url => url.pathname.endsWith("/fleet_status")
    ? { key_paired_vins: [vin], vehicle_info: { [vin]: { vehicle_command_protocol_required: true } } }
    : { state: "online" });
  send.mockRejectedValue(new Error("timeout"));
  await expect(fleet.command(vin, "honk_horn", {})).rejects.toThrow("uncertain");
  expect(send).toHaveBeenCalledExactlyOnceWith(config, `/api/1/vehicles/${vin}/command/honk_horn`, "placeholder-access", {});
});

test("unlock and trunks request confirmation before any Fleet or proxy call", async () => {
  const { fleet, request, send } = mockFleet(url => url.pathname.endsWith("/fleet_status")
    ? { key_paired_vins: [vin], vehicle_info: { [vin]: { vehicle_command_protocol_required: true } } }
    : { state: "online" });
  const server = createServer(config, undefined, fleet);
  const client = new Client({ name: "test-client", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    for (const name of ["unlock", "open_trunk", "open_frunk"]) {
      const response = await client.callTool({ name, arguments: { vehicle: vin } });
      expect(response.isError).toBe(true);
      expect(response.content).toEqual([expect.objectContaining({ text: expect.stringContaining("Ask the human") })]);
    }
    expect(request).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    const confirmed = await client.callTool({ name: "open_frunk", arguments: { vehicle: vin, confirm: true } });
    expect(confirmed.isError).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith(config, `/api/1/vehicles/${vin}/command/actuate_trunk`,
      "placeholder-access", { which_trunk: "front" });
  } finally {
    await client.close();
    await server.close();
  }
});

const streetAddress = "5020 Norton Healthcare Blvd #634c, Louisville, KY 40241";
const costcoAddress = "5020 Norton Healthcare Boulevard, Louisville, Kentucky 40241, United States";
const costco = { properties: {
  name: "Costco", housenumber: "5020", street: "Norton Healthcare Boulevard",
  city: "Louisville", state: "Kentucky", postcode: "40241", country: "United States",
} };

test.each(["AbortError", "TimeoutError"])("Photon retries after %s", async (errorName) => {
  const geocode = vi.spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new DOMException("Lookup timed out", errorName))
    .mockResolvedValueOnce(Response.json({ features: [costco] }));
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    await expect(navigationAddress("Costco Wholesale, Norton Healthcare Boulevard, Louisville, KY"))
      .resolves.toBe(costcoAddress);
    expect(geocode).toHaveBeenCalledTimes(2);
    expect(timeout.mock.calls).toEqual([[REQUEST_TIMEOUT_MS], [REQUEST_TIMEOUT_MS]]);
    expect(geocode.mock.calls[0][1]?.signal).not.toBe(geocode.mock.calls[1][1]?.signal);
  } finally {
    timeout.mockRestore();
    geocode.mockRestore();
  }
});

test.each([
  { scenario: "resolved business", destination: "Costco Wholesale, Norton Healthcare Boulevard, Louisville, KY",
    lookup: [costco], sent: costcoAddress },
  { scenario: "street address", destination: streetAddress, sent: streetAddress },
  { scenario: "no result", destination: "Costco Wholesale", lookup: [], message: "No street address matched" },
  { scenario: "lookup outage", destination: "Costco Wholesale", lookup: null, message: "Place lookup is unavailable" },
  { scenario: "ambiguous chain", destination: "Costco Wholesale",
    lookup: [costco, { properties: { ...costco.properties, housenumber: "3408", street: "Bardstown Road" } }],
    message: "Several addresses match" },
  { scenario: "Tesla rejects resolved address", destination: "Costco Wholesale", lookup: [costco],
    sent: costcoAddress, rejected: true, message: "Tesla rejected the navigation destination" },
])("send_navigation handles $scenario", async ({ destination, lookup, sent, rejected, message }) => {
  const geocode = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    lookup === null ? new Response(null, { status: 503 }) : Response.json({ features: lookup }));
  const { fleet, request, send } = mockFleet(url => url.pathname.endsWith("/fleet_status")
    ? { key_paired_vins: [vin], vehicle_info: { [vin]: { vehicle_command_protocol_required: true } } }
    : { state: "online" });
  if (rejected) send.mockRejectedValueOnce(new HttpError(400));
  const command = vi.spyOn(fleet, "command");
  const server = createServer(config, undefined, fleet);
  const client = new Client({ name: "test-client", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const response = await client.callTool({
      name: "send_navigation", arguments: { vehicle: vin, destination, wake: false },
    });
    if (lookup === undefined) {
      expect(geocode).not.toHaveBeenCalled();
    } else {
      expect(geocode).toHaveBeenCalledTimes(1);
      const url = new URL(String(geocode.mock.calls[0][0]));
      expect(url.origin + url.pathname).toBe("https://photon.komoot.io/api/");
      expect(url.searchParams.get("q")).toBe(destination);
    }
    if (sent) {
      const body = {
        type: "share_ext_content_raw", value: { "android.intent.extra.TEXT": sent },
        locale: "en-US", timestamp_ms: expect.stringMatching(/^\d+$/),
      };
      expect(command).toHaveBeenCalledExactlyOnceWith(vin, "navigation_request", body, false);
      expect(send).toHaveBeenCalledExactlyOnceWith(config, `/api/1/vehicles/${vin}/command/navigation_request`,
        "placeholder-access", body);
      if (lookup) expect(geocode).toHaveBeenCalledBefore(request);
    } else {
      expect(request).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
    expect(response.isError).toBe(Boolean(message));
    expect(response.content).toEqual([{
      type: "text",
      text: message ? expect.stringContaining(message) : JSON.stringify({ vehicle: "0001", result: true }),
    }]);
    expect(JSON.stringify(response.content)).not.toContain("HTTP 400");
  } finally {
    geocode.mockRestore();
    await client.close();
    await server.close();
  }
});

test("audit appends only safe fields and a VIN suffix", async () => {
  const args = { confirm: true, destination: "private address", latitude: 0, longitude: 0,
    access_token: "private token", private_key: "private key" };
  await audit(config, "send_navigation", vin, args, "success");
  await audit(config, "vehicle_location", vin, {}, "success");
  const lines = (await readFile(config.auditFile, "utf8")).trim().split("\n");
  expect(lines.map(line => JSON.parse(line))).toEqual([
    { tool: "send_navigation", vehicle: "0001", params: { confirm: true }, status: "success", timestamp: expect.any(String) },
    { tool: "vehicle_location", vehicle: "0001", params: {}, status: "success", timestamp: expect.any(String) },
  ]);
});

test("config refuses git tree storage, including a symlink into the tree", async () => {
  const link = join(dir, "repo-link");
  await symlink(process.cwd(), link);
  for (const path of [join(process.cwd(), "config"), join(link, "config")]) {
    expect(() => loadConfig({ SUPER_EV_MCP_CONFIG_DIR: path })).toThrow("outside the git working tree");
  }
});

test("keygen refuses a repo path and generates P-256 keys only in temporary storage", async () => {
  await expect(keygen({ ...config, keyFile: join(process.cwd(), "fleet-key.pem") })).rejects.toThrow("outside the git working tree");
  await chmod(config.dir, 0o755);
  await expect(keygen(config)).resolves.toMatchObject({ path: config.publicKeyFile });
  const originalPrivate = await readFile(config.keyFile);
  const originalPublic = await readFile(config.publicKeyFile);
  const key = createPrivateKey(originalPrivate);
  expect(key.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
  expect((await stat(config.keyFile)).mode & 0o777).toBe(0o600);
  expect((await stat(config.dir)).mode & 0o777).toBe(0o700);
  await expect(keygen(config)).rejects.toThrow("Use --force");
  expect(await readFile(config.keyFile)).toEqual(originalPrivate);
  expect(await readFile(config.publicKeyFile)).toEqual(originalPublic);
  await keygen(config, true);
  const replacement = await readFile(config.keyFile);
  expect(replacement).not.toEqual(originalPrivate);
  expect(await readFile(config.publicKeyFile, "utf8")).toBe(
    createPublicKey(replacement).export({ type: "spki", format: "pem" }),
  );
  expect((await stat(config.keyFile)).mode & 0o777).toBe(0o600);
});

test("guards src/ against raw .slice(-4) and literal 15000 outside their definitions", async () => {
  const entries = await readdir("src", { recursive: true });
  const violations: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".ts")) continue;
    const file = join("src", entry);
    const lines = (await readFile(file, "utf8")).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes(".slice(-4)") && !(file === join("src", "config.ts") && line.includes("return vin == null ? null : vin.slice(-4);"))) {
        violations.push(`${file}:${i + 1}: use vinSuffix() from src/config.ts instead of .slice(-4)`);
      }
      if (/\b15000\b/.test(line) && !(file === join("src", "config.ts") && line.includes("export const REQUEST_TIMEOUT_MS = 15000;"))) {
        violations.push(`${file}:${i + 1}: use REQUEST_TIMEOUT_MS from src/config.ts instead of literal 15000`);
      }
    }
  }
  expect(violations, violations.join("\n")).toEqual([]);
});
