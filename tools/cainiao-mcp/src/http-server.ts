#!/usr/bin/env node
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { BrowserSessionManager } from "./browser/browser-session-manager.js";
import { JsonPackageStore } from "./storage/json-package-store.js";
import { createToolHandlers } from "./mcp/tool-handlers.js";
import { resolveToolName } from "./cli/call-tool.js";
import { CainiaoProvider } from "./providers/cainiao-provider.js";
import { JdProvider } from "./providers/jd-provider.js";
import { TaobaoProvider } from "./providers/taobao-provider.js";

const emptyObjectSchema = { type: "object", properties: {} } as const;

const TOOL_LIST = [
  { name: "login_cainiao", description: "Open Cainiao Guoguo / Station express center for personal QR login.", inputSchema: emptyObjectSchema },
  { name: "login_taobao", description: "Open Taobao login page for personal QR login.", inputSchema: emptyObjectSchema },
  { name: "login_jd", description: "Open JD login page for personal QR login.", inputSchema: emptyObjectSchema },
  {
    name: "sync_packages",
    description: "Sync orders, shipping stages, and Cainiao pickup codes.",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string", enum: ["taobao", "jd", "cainiao"] } }
    }
  },
  {
    name: "get_my_packages",
    description: "List normalized packages with 5-stage shipping status and pickup codes.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", enum: ["taobao", "jd", "cainiao"] },
        stage: { type: "string", enum: ["ordered", "pending_shipment", "shipped", "in_transit", "arrived"] },
        includeDelivered: { type: "boolean" }
      }
    }
  },
  {
    name: "track_package",
    description: "Track a single package by packageId, trackingNumber, or orderId.",
    inputSchema: {
      type: "object",
      properties: {
        packageId: { type: "string" },
        trackingNumber: { type: "string" },
        orderId: { type: "string" }
      }
    }
  },
  {
    name: "parse_pickup_sms",
    description: "Parse Cainiao station pickup SMS text into structured pickup code & station.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" }, save: { type: "boolean" } },
      required: ["text"]
    }
  },
  { name: "get_delivered_today", description: "List packages arrived or delivered today.", inputSchema: emptyObjectSchema }
];

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function checkRequestSecurity(req: IncomingMessage, expectedToken?: string): { ok: boolean; status?: number; message?: string } {
  // Reject cross-site browser requests (DNS rebinding / localhost CSRF defense)
  if (req.headers.origin || req.headers["sec-fetch-site"]) {
    return { ok: false, status: 403, message: "Browser cross-origin requests are not permitted on MCP endpoint" };
  }
  if (!expectedToken) {
    const hostHeader = String(req.headers.host ?? "").trim().toLowerCase().replace(/:\d+$/, "");
    if (!LOOPBACK_HOSTS.has(hostHeader)) {
      return { ok: false, status: 403, message: "Invalid Host header for loopback MCP server" };
    }
    return { ok: true };
  }
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return { ok: false, status: 401, message: "Unauthorized MCP request" };
  const a = Buffer.from(match[1]);
  const b = Buffer.from(expectedToken);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, status: 401, message: "Unauthorized MCP request" };
  }
  return { ok: true };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) throw new Error("Request body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(text);
}

export function startMcpHttpServer(options: { host?: string; port?: number; token?: string } = {}) {
  const config = loadConfig();
  const host = options.host ?? process.env.CAINIAO_MCP_HOST ?? "127.0.0.1";
  const port = options.port ?? Number(process.env.CAINIAO_MCP_PORT ?? 4399);
  const token = options.token ?? process.env.CAINIAO_MCP_TOKEN?.trim();

  if (!LOOPBACK_HOSTS.has(host) && !token) {
    throw new Error("CAINIAO_MCP_TOKEN is required when binding Cainiao MCP HTTP server to a non-loopback address.");
  }

  const browserSessions = new BrowserSessionManager({
    profileRoot: config.profileDir,
    headless: config.headless,
    cdpUrl: config.cdpUrl,
    unifiedAliProfile: config.unifiedAliProfile
  });
  const handlers = createToolHandlers({
    store: new JsonPackageStore(join(config.dataDir, "packages.json")),
    timezone: config.timezone,
    providers: [
      new TaobaoProvider(browserSessions.getSession("taobao"), { artifactDir: config.artifactDir }),
      new JdProvider(browserSessions.getSession("jd"), { artifactDir: config.artifactDir }),
      new CainiaoProvider(browserSessions.getSession("cainiao"), { artifactDir: config.artifactDir })
    ]
  });

  const server = createServer(async (req, res) => {
    try {
      const sec = checkRequestSecurity(req, token);
      if (!sec.ok) {
        sendJson(res, sec.status ?? 403, { error: sec.message });
        return;
      }
      if (req.method === "GET" && req.url === "/health") {
        sendJson(res, 200, { ok: true, service: "cainiao-parcel-mcp", version: "0.2.0" });
        return;
      }
      if (req.method !== "POST" || (req.url !== "/mcp" && req.url !== "/")) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      if (!String(req.headers["content-type"] ?? "").toLowerCase().includes("application/json")) {
        sendJson(res, 415, { error: "Content-Type must be application/json" });
        return;
      }

      const msg = JSON.parse(await readBody(req)) as {
        jsonrpc?: string;
        id?: string | number | null;
        method?: string;
        params?: Record<string, any>;
      };

      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }

      if (msg.method === "initialize") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "cainiao-parcel-mcp", version: "0.2.0" }
          }
        });
        return;
      }

      if (msg.method === "tools/list") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: TOOL_LIST }
        });
        return;
      }

      if (msg.method === "tools/call") {
        const rawName = String(msg.params?.name ?? "");
        const resolved = resolveToolName(rawName);
        const fn = handlers[resolved];
        if (typeof fn !== "function") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Unknown tool: ${rawName}` }
          });
          return;
        }
        const args = (msg.params?.arguments ?? {}) as never;
        const result = await fn(args);
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result
        });
        return;
      }

      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Unsupported method: ${msg.method}` }
      });
    } catch (error) {
      sendJson(res, 500, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) }
      });
    }
  });

  server.listen(port, host);
  return {
    server,
    close: async () => {
      await browserSessions.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] === currentFile) {
  const instance = startMcpHttpServer();
  instance.server.once("listening", () => {
    const addr = instance.server.address();
    console.log(`Cainiao MCP HTTP server listening on ${JSON.stringify(addr)}`);
  });
  process.once("SIGINT", () => void instance.close().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void instance.close().finally(() => process.exit(0)));
}
