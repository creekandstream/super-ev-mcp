import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { startLogin, TokenStore } from "./auth.js";
import { type Config, UserError, vinSuffix } from "./config.js";
import { Fleet } from "./fleet.js";
import { navigationAddress } from "./navigation.js";

const vehicle = z.string().regex(/^(?:[A-HJ-NPR-Z0-9]{4}|[A-HJ-NPR-Z0-9]{17})$/i)
  .transform(value => value.toUpperCase()).describe("VIN suffix from list_vehicles, or full VIN if suffixes collide");
const wake = z.boolean().optional().describe("Allow waking an asleep vehicle");
const confirm = z.boolean().optional().describe("True only after the human confirms this action");

type AuditValue = boolean | number;

export async function audit(config: Config, tool: string, vehicle: string | undefined,
  params: { wake?: boolean; confirm?: boolean; celsius?: number; percent?: number }, status: string) {
  const safe: Record<string, AuditValue> = {};
  for (const key of ["wake", "confirm"] as const) {
    if (typeof params[key] === "boolean") safe[key] = params[key];
  }
  if (typeof params.celsius === "number" && params.celsius >= 15 && params.celsius <= 28) {
    safe.celsius = params.celsius;
  }
  if (typeof params.percent === "number" && Number.isInteger(params.percent) && params.percent >= 50 && params.percent <= 100) {
    safe.percent = params.percent;
  }
  await mkdir(config.dir, { recursive: true, mode: 0o700 });
  const log = await open(config.auditFile,
    constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await log.writeFile(JSON.stringify({ timestamp: new Date().toISOString(), tool,
      vehicle: vinSuffix(vehicle), params: safe, status }) + "\n");
  } finally {
    await log.close();
  }
}

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

export function createServer(config: Config, store = new TokenStore(config), fleet = new Fleet(config, store)) {
  const server = new McpServer({ name: "super-ev-mcp", version: "1.0.0" });
  let loginInProgress = false;

  async function run(tool: string, args: { vehicle?: string; wake?: boolean; confirm?: boolean;
    celsius?: number; percent?: number }, work: () => Promise<unknown>, needsConfirmation = false) {
    let value: unknown;
    let status = "success";
    if (needsConfirmation && args.confirm !== true) {
      status = "confirmation_required";
      value = { message: "Ask the human to confirm this action, then call again with confirm: true." };
    } else {
      try {
        value = await work();
      } catch (error) {
        status = "error";
        value = { message: error instanceof UserError ? error.message : "Request failed. Check local configuration and connectivity." };
      }
    }
    try {
      await audit(config, tool, args.vehicle, args, status);
    } catch {
      return { ...result({ status, result: value, audit: "Unable to append to the local audit log." }), isError: true };
    }
    return { ...result(value), isError: status !== "success" };
  }

  const readOnly = { readOnlyHint: true, openWorldHint: true };
  server.registerTool("list_vehicles", {
    description: "List vehicles using VIN suffixes and connectivity state.", annotations: readOnly,
  }, () => run("list_vehicles", {}, () => fleet.list()));

  server.registerTool("vehicle_status", {
    description: "Read status without waking the vehicle. Uses cached data while asleep or offline.",
    inputSchema: { vehicle }, annotations: readOnly,
  }, args => run("vehicle_status", args, async () => fleet.status(await fleet.resolve(args.vehicle))));

  server.registerTool("vehicle_data_live", {
    description: "Read live vehicle data. Set wake to true to wake a sleeping vehicle.",
    inputSchema: { vehicle, wake }, annotations: { openWorldHint: true },
  }, args => run("vehicle_data_live", args, async () => fleet.live(await fleet.resolve(args.vehicle), args.wake)));

  server.registerTool("vehicle_location", {
    description: "Read the vehicle's location with vehicle_location consent. Use only when the human asks for location.",
    inputSchema: { vehicle, wake }, annotations: { openWorldHint: true },
  }, args => run("vehicle_location", args, async () => fleet.location(await fleet.resolve(args.vehicle), args.wake)));

  server.registerTool("fleet_status", {
    description: "Check virtual key pairing and signed command readiness without waking the vehicle.",
    inputSchema: { vehicle }, annotations: readOnly,
  }, args => run("fleet_status", args, async () => fleet.readiness(await fleet.resolve(args.vehicle))));

  function command<Shape extends z.ZodRawShape>(tool: string, description: string, route: string,
    shape: Shape, body: (input: z.output<z.ZodObject<Shape>>) => Record<string, unknown> | Promise<Record<string, unknown>>,
    options: { confirm?: boolean; idempotent?: boolean } = {}) {
    // Parse the command-specific fields here to preserve the inference of the generic schema.
    const fields = z.object(shape);
    const inputSchema = z.object({ ...shape as z.ZodRawShape, vehicle, wake,
      ...(options.confirm ? { confirm } : {}) });
    server.registerTool(tool, {
      description, inputSchema,
      annotations: { openWorldHint: true, destructiveHint: !!options.confirm, idempotentHint: !!options.idempotent },
    }, input => {
      const args = input as typeof input & { confirm?: boolean };
      return run(tool, args, async () => {
        const payload = await body(fields.parse(input));
        return fleet.command(await fleet.resolve(args.vehicle), route, payload, args.wake);
      }, options.confirm);
    });
  }

  command("climate_on", "Start climate control.", "auto_conditioning_start", {}, () => ({}), { idempotent: true });
  command("climate_off", "Stop climate control.", "auto_conditioning_stop", {}, () => ({}), { idempotent: true });
  command("set_temperature", "Set both climate zones in degrees Celsius.", "set_temps",
    { celsius: z.number().min(15).max(28) },
    ({ celsius }) => ({ driver_temp: celsius, passenger_temp: celsius }), { idempotent: true });
  command("charge_start", "Start charging.", "charge_start", {}, () => ({}), { idempotent: true });
  command("charge_stop", "Stop charging.", "charge_stop", {}, () => ({}), { idempotent: true });
  command("set_charge_limit", "Set the charging limit as a percentage.", "set_charge_limit",
    { percent: z.number().int().min(50).max(100) }, ({ percent }) => ({ percent }), { idempotent: true });
  command("lock", "Lock the vehicle.", "door_lock", {}, () => ({}), { idempotent: true });
  command("unlock", "Unlock the vehicle after human confirmation.", "door_unlock", { confirm }, () => ({}), { confirm: true, idempotent: true });
  command("open_trunk", "Open or actuate the rear trunk after human confirmation.", "actuate_trunk",
    { confirm }, () => ({ which_trunk: "rear" }), { confirm: true });
  command("open_frunk", "Open the front trunk after human confirmation.", "actuate_trunk",
    { confirm }, () => ({ which_trunk: "front" }), { confirm: true });
  command("honk", "Honk the horn.", "honk_horn", {}, () => ({}));
  command("flash_lights", "Flash the vehicle lights.", "flash_lights", {}, () => ({}));
  command("send_navigation", "Share a destination with the in-car navigation system.", "navigation_request",
    { destination: z.string().trim().min(1).max(512).describe("Enter a street address or a place name. Include the city or neighborhood for businesses with multiple locations.") }, async ({ destination }) => ({
      type: "share_ext_content_raw", value: { "android.intent.extra.TEXT": await navigationAddress(destination) },
      locale: "en-US", timestamp_ms: Date.now().toString(),
    }));

  server.registerTool("login", {
    description: "Link a Tesla account using a browser window, or use the CLI login command.",
    annotations: { openWorldHint: true },
  }, () => run("login", {}, async () => {
    if (server.server.getClientCapabilities()?.elicitation?.url === undefined) {
      return { message: "Run super-ev-mcp login in a terminal to link your account." };
    }
    if (loginInProgress) throw new UserError("A Tesla login is already in progress.");
    loginInProgress = true;
    try {
      const login = await startLogin(config, store);
      // A callback can finish while the client is still displaying the elicitation.
      void login.done.catch(() => {});
      const elicitationId = randomUUID();
      try {
        const response = await server.server.elicitInput({
          mode: "url", elicitationId, url: login.url.href, message: "Open Tesla to authorize Super EV MCP.",
        }, { timeout: 300000 });
        if (response.action !== "accept") login.cancel();
        await login.done;
        await server.server.createElicitationCompletionNotifier(elicitationId)().catch(() => {});
      } finally {
        login.cancel();
        await login.done.catch(() => {});
      }
      return { message: "Tesla login saved." };
    } finally {
      loginInProgress = false;
    }
  }));
  return server;
}
