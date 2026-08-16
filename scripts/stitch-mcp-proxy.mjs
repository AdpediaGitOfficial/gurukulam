#!/usr/bin/env node
/**
 * stdio <-> HTTP proxy for Google Stitch's MCP endpoint.
 *
 * Stitch advertises a malformed schema: `upload_design_md`'s outputSchema
 * `$ref`s `#/$defs/ScreenInstance` but the schema carries no `$defs`. Clients
 * that validate tool schemas reject the entire `tools/list` payload over that
 * one bad reference, so all 15 tools vanish. This proxy forwards every
 * JSON-RPC message untouched except `tools/list` results, where unresolvable
 * `$ref`s are repaired before the payload reaches the client.
 *
 * Wire the endpoint up via `.mcp.json`; STITCH_API_KEY supplies the credential.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ENDPOINT = process.env.STITCH_MCP_URL || "https://stitch.googleapis.com/mcp";

/**
 * Read one key out of .env.local. MCP servers are spawned by the client, so
 * nothing else loads that file for us — and keeping the credential there
 * (gitignored) beats requiring a shell export in every terminal.
 */
function readEnvLocal(key) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let contents;
  try {
    contents = readFileSync(resolve(repoRoot, ".env.local"), "utf8");
  } catch {
    return undefined;
  }
  for (const line of contents.split("\n")) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/i);
    if (match?.[1] !== key) continue;
    return match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return undefined;
}

const API_KEY = process.env.STITCH_API_KEY || readEnvLocal("STITCH_API_KEY");

if (!API_KEY) {
  process.stderr.write(
    "stitch-mcp-proxy: no STITCH_API_KEY. Add it to .env.local or export it, then restart.\n"
  );
  process.exit(1);
}

/** Collect the `$defs` names a schema actually defines, at any depth. */
function collectDefs(node, found = new Set()) {
  if (!node || typeof node !== "object") return found;
  if (Array.isArray(node)) {
    for (const item of node) collectDefs(item, found);
    return found;
  }
  if (node.$defs && typeof node.$defs === "object") {
    for (const name of Object.keys(node.$defs)) found.add(name);
  }
  for (const value of Object.values(node)) collectDefs(value, found);
  return found;
}

/**
 * Replace `$ref`s pointing at missing `$defs` with a permissive schema.
 * Returns true when something was repaired.
 */
function repairRefs(node, defs) {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    let touched = false;
    for (const item of node) touched = repairRefs(item, defs) || touched;
    return touched;
  }

  let touched = false;
  const ref = node.$ref;
  if (typeof ref === "string" && ref.startsWith("#/$defs/")) {
    if (!defs.has(ref.slice("#/$defs/".length))) {
      delete node.$ref;
      // A bare object schema validates anything, which keeps the tool usable.
      node.type ??= "object";
      touched = true;
    }
  }
  for (const value of Object.values(node)) touched = repairRefs(value, defs) || touched;
  return touched;
}

function sanitizeTools(tools) {
  if (!Array.isArray(tools)) return;
  for (const tool of tools) {
    for (const key of ["inputSchema", "outputSchema"]) {
      const schema = tool?.[key];
      if (!schema || typeof schema !== "object") continue;
      if (repairRefs(schema, collectDefs(schema))) {
        process.stderr.write(`stitch-mcp-proxy: repaired ${key} of "${tool.name}"\n`);
      }
    }
  }
}

/** Extract JSON-RPC payloads from either a JSON or an SSE response body. */
function parseBody(contentType, text) {
  if (!text.trim()) return [];
  if (contentType.includes("text/event-stream")) {
    return text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .map((chunk) => JSON.parse(chunk));
  }
  return [JSON.parse(text)];
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function forward(message) {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "X-Goog-Api-Key": API_KEY,
    },
    body: JSON.stringify(message),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 500)}`);
  }

  for (const payload of parseBody(response.headers.get("content-type") || "", text)) {
    if (payload?.result?.tools) sanitizeTools(payload.result.tools);
    send(payload);
  }
}

async function handle(message) {
  try {
    await forward(message);
  } catch (error) {
    // Notifications carry no id and must never draw a response.
    if (message?.id === undefined || message?.id === null) {
      process.stderr.write(`stitch-mcp-proxy: ${error.message}\n`);
      return;
    }
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32603, message: `stitch-mcp-proxy: ${error.message}` },
    });
  }
}

// Serialize requests so responses leave in the order they arrived.
let queue = Promise.resolve();
let buffer = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;

    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write(`stitch-mcp-proxy: dropped unparseable line: ${line.slice(0, 200)}\n`);
      continue;
    }
    queue = queue.then(() => handle(message));
  }
});

// No process.exit() here: the tools/list payload exceeds a 64KB pipe buffer, and
// exiting would truncate whatever stdout has not flushed. With stdin ended and
// the queue settled there are no live handles left, so Node exits on its own.
process.stdin.on("end", () => {
  queue.catch((error) => {
    process.stderr.write(`stitch-mcp-proxy: ${error.message}\n`);
  });
});
