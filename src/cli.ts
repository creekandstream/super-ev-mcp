#!/usr/bin/env node
import { access } from "node:fs/promises";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { startLogin, TokenStore } from "./auth.js";
import { loadConfig, UserError } from "./config.js";
import { createServer } from "./server.js";
import { keygen, partnerRegister } from "./setup.js";

const help = `Usage: super-ev-mcp [command]

  serve                                        Start the MCP stdio server (default)
  login                                        Authorize via a local browser callback
  partner-register --domain DOMAIN              Register and check each applicable region
  partner-register --domain DOMAIN --dry-run    Print requests without sending them
  partner-register --domain DOMAIN --check-only Check regional public key registration
  keygen [--force]                             Generate the virtual key pair on your proxy computer
  doctor                                       Check local setup
  --help                                       Show this help`;

async function main() {
  const [subcommand = "serve", ...args] = process.argv.slice(2);
  if (subcommand === "keygen" && (args.includes("--help") || args.includes("-h"))) {
    console.log(`Usage: super-ev-mcp keygen [--force]

Run keygen on your own computer where tesla-http-proxy runs.
  --force  Replace the existing key pair`);
    return;
  }
  if (subcommand === "--help" || subcommand === "-h" || args.includes("--help")) {
    console.log(help);
    return;
  }
  if (!["serve", "login", "partner-register", "keygen", "doctor"].includes(subcommand)) {
    throw new UserError("Unknown command. Run super-ev-mcp --help.");
  }
  if (subcommand !== "partner-register" && subcommand !== "keygen" && args.length) {
    throw new UserError("Unexpected arguments.");
  }
  const config = loadConfig();
  switch (subcommand) {
    case "serve":
      await createServer(config).connect(new StdioServerTransport());
      break;
    case "login": {
      const login = await startLogin(config, new TokenStore(config));
      console.log(`Open this URL in a browser:\n${login.url.href}`);
      await login.done;
      console.log("Tesla login saved.");
      break;
    }
    case "partner-register": {
      const { values } = parseArgs({ args, options: {
        domain: { type: "string" }, "dry-run": { type: "boolean" }, "check-only": { type: "boolean" },
      } });
      if (!values.domain) throw new UserError("Supply --domain DOMAIN.");
      await partnerRegister(config, values.domain.toLowerCase(), !!values["dry-run"], !!values["check-only"]);
      break;
    }
    case "keygen": {
      const { values } = parseArgs({ args, options: { force: { type: "boolean" } } });
      const key = await keygen(config, values.force);
      console.log(`Public key: ${key.path}\nHost at: ${key.hostAt}
Back up the private key at ${config.keyFile} to a password manager immediately, for example as a secure note.
If you lose the private key and its backup, generate a new pair, re-host the public key, and re-pair the virtual key.`);
      break;
    }
    case "doctor": {
      const app = config.region === "cn" ? config.chinaCredentials : config.credentials;
      const checks = [
        ["Developer app credentials", !!app.id && !!app.secret],
        ["Token store", await readable(config.tokenFile)],
        ["Virtual private key", await readable(config.keyFile)],
        ["Proxy CA file (optional)", !config.proxyCA || await readable(config.proxyCA)],
      ] as const;
      for (const [item, ok] of checks) console.log(`${item}: ${ok ? "OK" : "missing or inaccessible"}`);
      if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
      break;
    }
  }
}

async function readable(path: string) {
  return access(path).then(() => true, () => false);
}

main().catch(error => {
  console.error(error instanceof UserError ? error.message : "Super EV MCP failed. Check arguments, configuration, and local permissions.");
  process.exitCode = 1;
});
