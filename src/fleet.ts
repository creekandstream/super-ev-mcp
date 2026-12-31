import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { type Config, regions, REQUEST_TIMEOUT_MS, UserError, vinSuffix } from "./config.js";

type ObjectData = Record<string, unknown>;
export function object(value: unknown): ObjectData {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ObjectData : {};
}

export class HttpError extends UserError {
  constructor(readonly status: number) {
    super(`Tesla request failed (HTTP ${status}).`);
  }
}

function uncertainOutcomeError() {
  return new UserError("Command outcome is uncertain. Verify the vehicle state before sending another request.");
}

export async function jsonRequest(url: string, token: string, body?: ObjectData, request = fetch) {
  const response = await request(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new HttpError(response.status);
  return object(await response.json()).response;
}

export async function proxyCommand(config: Config, path: string, token: string, body: ObjectData) {
  const ca = config.proxyCA ? await readFile(config.proxyCA) : undefined;
  const payload = JSON.stringify(body);
  return new Promise<unknown>((resolve, reject) => {
    const request = httpsRequest(new URL(path, config.proxyUrl), {
      ca, method: "POST", signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload) },
    }, response => {
      response.on("error", reject);
      const status = response.statusCode ?? 500;
      if (status < 200 || status >= 300) {
        response.resume();
        reject(new HttpError(status));
        return;
      }
      let content = "";
      response.setEncoding("utf8").on("data", chunk => {
        content += chunk;
        if (content.length > 65536) request.destroy(new Error());
      }).on("end", () => {
        try {
          resolve(object(JSON.parse(content)).response);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("error", reject);
    request.end(payload);
  });
}

const vinSchema = z.string().regex(/^[A-HJ-NPR-Z0-9]{17}$/);
const stateSchema = z.enum(["online", "asleep", "offline", "waking", "unknown"]);
const vehicleSchema = z.object({ vin: vinSchema, state: stateSchema.catch("unknown") });

const snapshot = z.object({
  charge_state: z.object({
    battery_level: z.number().optional(), charging_state: z.enum(["Charging", "Complete",
      "Disconnected", "NoPower", "Starting", "Stopped", "Calibrating"]).optional(),
    charge_limit_soc: z.number().optional(), battery_range: z.number().optional(),
    timestamp: z.number().optional(),
  }).optional(),
  climate_state: z.object({
    inside_temp: z.number().nullable().optional(), outside_temp: z.number().nullable().optional(),
    is_climate_on: z.boolean().optional(), driver_temp_setting: z.number().optional(),
    timestamp: z.number().optional(),
  }).optional(),
  vehicle_state: z.object({
    locked: z.boolean().optional(), odometer: z.number().optional(),
    ft: z.number().optional(), rt: z.number().optional(), timestamp: z.number().optional(),
  }).optional(),
});
const optionalBlock = <T extends z.ZodType>(schema: T) => schema.nullish().catch(undefined);
const safeSnapshot = z.object({
  charge_state: optionalBlock(snapshot.shape.charge_state),
  climate_state: optionalBlock(snapshot.shape.climate_state),
  vehicle_state: optionalBlock(snapshot.shape.vehicle_state),
});
const endpoints = "charge_state;climate_state;vehicle_state";
const location = z.object({
  latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180),
  timestamp: z.number().optional(),
});

export class Fleet {
  private wakes = new Map<string, number[]>();
  private waking = new Map<string, Promise<void>>();

  constructor(private config: Config, private tokens: { accessToken(): Promise<string> },
    private request = fetch, private send = proxyCommand,
    private pause: (ms: number) => Promise<unknown> = wait) {}

  private async api(path: string, body?: ObjectData) {
    return jsonRequest(regions[this.config.region].fleet + "/api/1/vehicles" + path,
      await this.tokens.accessToken(), body, this.request);
  }

  private async vehicles() {
    const vehicles = new Map<string, z.infer<typeof vehicleSchema>>();
    for (let page = 1; ; page++) {
      const rows = z.array(vehicleSchema).parse(await this.api(`?page=${page}&per_page=100`));
      const lastSize = vehicles.size;
      for (const row of rows) vehicles.set(row.vin, row);
      if (rows.length < 100 || vehicles.size === lastSize) return [...vehicles.values()];
    }
  }

  async list() {
    return (await this.vehicles()).map(({ vin, state }) => ({ vehicle: vinSuffix(vin), state }));
  }

  async resolve(selector: string) {
    if (selector.length === 17) return vinSchema.parse(selector);
    const matches = (await this.vehicles()).filter(({ vin }) => vin.endsWith(selector));
    if (matches.length !== 1) throw new UserError("Vehicle suffix must match exactly one vehicle. Supply the full VIN if suffixes collide.");
    return matches[0].vin;
  }

  private async state(vin: string) {
    return stateSchema.catch("unknown").parse(object(await this.api(`/${vin}`)).state);
  }

  async status(vin: string) {
    const state = await this.state(vin);
    if (state === "online") return this.snapshot(vin, state, false);
    return this.snapshot(vin, state, true);
  }

  async live(vin: string, wake: boolean | undefined) {
    await this.ensureOnline(vin, wake);
    return this.snapshot(vin, "online", false);
  }

  private async snapshot(vin: string, state: string, cached: boolean) {
    const route = cached ? "vehicle_data_cached" : `vehicle_data?endpoints=${encodeURIComponent(endpoints)}`;
    try {
      const data = safeSnapshot.parse(object(await this.api(`/${vin}/${route}`)));
      return { vehicle: vinSuffix(vin), state, source: cached ? "cached" : "live", data };
    } catch (error) {
      if (cached && error instanceof HttpError && [404, 412].includes(error.status)) {
        return { vehicle: vinSuffix(vin), state, source: "unavailable", data: null };
      }
      throw error;
    }
  }

  async location(vin: string, wake: boolean | undefined) {
    await this.ensureOnline(vin, wake);
    const response = object(await this.api(`/${vin}/vehicle_data?endpoints=location_data`));
    const coordinates = location.safeParse(response.drive_state ?? response.location_data);
    if (!coordinates.success) throw new UserError("Location is unavailable. Check vehicle_location consent and private data permissions.");
    return { vehicle: vinSuffix(vin), ...coordinates.data };
  }

  private async ensureOnline(vin: string, wake: boolean | undefined) {
    if (await this.state(vin) === "online") return;
    if (!wake) throw new UserError("Vehicle is offline or asleep. Use wake: true to request a wake.");
    const pending = this.waking.get(vin);
    if (pending) return pending;
    const waking = this.wake(vin).finally(() => this.waking.delete(vin));
    this.waking.set(vin, waking);
    return waking;
  }

  private async wake(vin: string) {
    const now = Date.now();
    const recent = (this.wakes.get(vin) ?? []).filter(time => now - time < 3600000);
    if (recent.length >= this.config.wakesPerHour ||
        now - (recent.at(-1) ?? -Infinity) < this.config.wakeIntervalMs) {
      throw new UserError("Vehicle wake rate limit reached. Try again later.");
    }
    this.wakes.set(vin, [...recent, now]);
    const result = object(await this.api(`/${vin}/wake_up`, {}));
    if (result.state === "online") return;
    for (const seconds of [2, 4, 8, 16, 30]) {
      await this.pause(seconds * 1000);
      if (await this.state(vin) === "online") return;
    }
    throw new UserError("Tesla did not report the vehicle online after the wake request.");
  }

  async readiness(vin: string) {
    const status = object(await this.api("/fleet_status", { vins: [vin] }));
    const info = object(object(status.vehicle_info)[vin]);
    return {
      vehicle: vinSuffix(vin),
      paired: Array.isArray(status.key_paired_vins) && status.key_paired_vins.includes(vin),
      // The proxy can fall back to REST on legacy hardware. Require the signed protocol.
      signedProtocol: info.vehicle_command_protocol_required === true &&
        info.vehicle_command_protocol_supported !== false,
      firmware: z.string().regex(/^\d{4}\.\d{1,2}(?:\.\d{1,4}){0,3}$/).safeParse(info.firmware_version).data,
    };
  }

  async command(vin: string, command: string, body: ObjectData, wake = true) {
    const { paired, signedProtocol } = await this.readiness(vin);
    if (!paired) throw new UserError("Virtual key is not paired. Open https://tesla.com/_ak/<your-domain> in the Tesla app and approve pairing.");
    if (!signedProtocol) throw new UserError("Fleet status does not report the required signed protocol. Update vehicle firmware and verify compatibility.");
    await this.ensureOnline(vin, wake);
    const token = await this.tokens.accessToken();
    let result: unknown;
    try {
      result = await this.send(this.config, `/api/1/vehicles/${vin}/command/${command}`, token, body);
    } catch (error) {
      if (command === "navigation_request" && error instanceof HttpError && error.status === 400) {
        throw new UserError("Tesla rejected the navigation destination. Pass a full street address including the city, region, and postal code where applicable.");
      }
      if (error instanceof HttpError && error.status < 500 && ![408, 425, 499].includes(error.status)) throw error;
      throw uncertainOutcomeError();
    }
    if (object(result).result === false) throw new UserError("Tesla declined the command.");
    if (object(result).result !== true) throw uncertainOutcomeError();
    return { vehicle: vinSuffix(vin), result: true };
  }
}
