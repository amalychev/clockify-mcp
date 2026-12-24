import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ClockifyClient, ClockifyError } from "./clockify-client.js";
import { ConfigError, normalizeApiUrl, resolveConfig, type Config } from "./config.js";
import { header, publicOrigin, readRaw, sendJson } from "./http-util.js";
import { OAuthServer, oauthOptionsFromEnv, type OAuthOptions } from "./oauth.js";
import { isOwnToken, type ClockifyCredentials } from "./oauth-store.js";
import { buildServer } from "./server.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Someone is watching the sign-in page load, so give up sooner than a tool call would. */
const SIGN_IN_TIMEOUT_MS = 20_000;

/**
 * Hostnames that must never be reachable from a hosted deployment (SSRF guard).
 * The pattern is anchored at both ends, so every prefix needs its own `.*`.
 */
const PRIVATE_HOST =
  /^(localhost|.*\.localhost|0\.0\.0\.0|127\..*|10\..*|192\.168\..*|169\.254\..*|172\.(1[6-9]|2\d|3[01])\..*|\[::1?\]|\[::ffff:.*|\[f[cd][0-9a-f]{2}:.*|\[fe[89ab][0-9a-f]:.*|localhost\.localdomain|.*\.internal|.*\.local|.*\.lan|.*\.home\.arpa)$/i;

/**
 * Files served next to the landing page: icons, the web manifest and the social
 * preview image. Everything is small, immutable and referenced by the page head,
 * so each entry carries its own content type and cache lifetime.
 */
const STATIC_ASSETS: Record<string, { file: string; type: string; maxAge: number }> = {
  "/favicon.ico": { file: "favicon.ico", type: "image/x-icon", maxAge: 604800 },
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml", maxAge: 604800 },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png", maxAge: 604800 },
  "/icon-192.png": { file: "icon-192.png", type: "image/png", maxAge: 604800 },
  "/icon-512.png": { file: "icon-512.png", type: "image/png", maxAge: 604800 },
  "/og-image.png": { file: "og-image.png", type: "image/png", maxAge: 604800 },
  "/site.webmanifest": { file: "site.webmanifest", type: "application/manifest+json", maxAge: 86400 },
};

export interface HttpOptions {
  port: number;
  host: string;
  /** Absolute path of the landing page served at `/`. */
  landingPath: string;
  /** Directory holding the static assets referenced by the landing page. */
  assetsPath: string;
  /** When set, only these Clockify hosts may be targeted. */
  allowedInstances: string[];
  /** Fallbacks used when a request omits the corresponding header. */
  defaults: {
    apiKey?: string;
    apiUrl?: string;
    workspaceId?: string;
    workspaceLock?: string;
    projectId?: string;
    readOnly?: string;
    timeZone?: string;
    timeoutMs?: string;
  };
  /** Sign-in for clients that cannot send headers. Off unless an encryption key is set. */
  oauth?: OAuthOptions;
}

export function httpOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): HttpOptions {
  const here = dirname(fileURLToPath(import.meta.url));
  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? "0.0.0.0",
    landingPath: env.LANDING_PATH ?? resolve(here, "..", "landing.html"),
    assetsPath: env.ASSETS_PATH ?? resolve(here, "..", "assets"),
    allowedInstances: (env.CLOCKIFY_ALLOWED_INSTANCES ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
    defaults: {
      apiKey: env.CLOCKIFY_API_KEY,
      apiUrl: env.CLOCKIFY_API_URL,
      workspaceId: env.CLOCKIFY_WORKSPACE_ID,
      workspaceLock: env.CLOCKIFY_WORKSPACE_LOCK,
      projectId: env.CLOCKIFY_PROJECT_ID,
      readOnly: env.CLOCKIFY_READ_ONLY,
      timeZone: env.CLOCKIFY_TIMEZONE,
      timeoutMs: env.CLOCKIFY_TIMEOUT_MS,
    },
    oauth: oauthOptionsFromEnv(env),
  };
}

/**
 * A blank header counts as absent, so a configuration template shipped with
 * empty strings falls back to the deployment defaults instead of overriding
 * them with nothing.
 */
function configHeader(req: IncomingMessage, name: string): string | undefined {
  return header(req, name)?.trim() || undefined;
}

/** Bearer tokens are accepted as an alternative to the X-Clockify-Key header. */
function bearerToken(req: IncomingMessage): string | undefined {
  const auth = header(req, "authorization");
  const match = auth && /^Bearer\s+(.+)$/i.exec(auth);
  return match ? match[1].trim() : undefined;
}

/** Builds a per-request config from headers, falling back to deployment defaults. */
export function configFromRequest(req: IncomingMessage, options: HttpOptions): Config {
  const { defaults } = options;
  const config = resolveConfig({
    apiKey: configHeader(req, "x-clockify-key") ?? bearerToken(req) ?? defaults.apiKey,
    apiUrl: configHeader(req, "x-clockify-url") ?? defaults.apiUrl,
    workspaceId: configHeader(req, "x-clockify-workspace-id") ?? defaults.workspaceId,
    workspaceLock: configHeader(req, "x-clockify-workspace-lock") ?? defaults.workspaceLock,
    projectId: configHeader(req, "x-clockify-project-id") ?? defaults.projectId,
    readOnly: configHeader(req, "x-clockify-read-only") ?? defaults.readOnly,
    timeZone: configHeader(req, "x-clockify-timezone") ?? defaults.timeZone,
    authType: configHeader(req, "x-clockify-auth-type"),
    timeoutMs: defaults.timeoutMs,
  });

  assertInstanceAllowed(config.apiUrl, options);
  return config;
}

/**
 * The same config from what the sign-in page stored. The address always comes
 * from there, never from a header: the stored key must not be sent elsewhere.
 * The other headers may only narrow access further.
 */
export function configFromCredentials(
  credentials: ClockifyCredentials,
  options: HttpOptions,
  req?: IncomingMessage,
): Config {
  const { defaults } = options;
  const on = (value: string | undefined) => value?.trim().toLowerCase() === "true";
  const fromHeader = (name: string) => req && configHeader(req, name);
  const lockedHere = on(defaults.workspaceLock);
  const config = resolveConfig({
    apiKey: credentials.apiKey,
    apiUrl: credentials.url ?? defaults.apiUrl,
    workspaceId: (lockedHere ? undefined : fromHeader("x-clockify-workspace-id")) ?? defaults.workspaceId,
    workspaceLock: String(lockedHere || on(fromHeader("x-clockify-workspace-lock"))),
    projectId: fromHeader("x-clockify-project-id") ?? defaults.projectId,
    readOnly: String(credentials.readOnly || on(defaults.readOnly) || on(fromHeader("x-clockify-read-only"))),
    timeZone: fromHeader("x-clockify-timezone") ?? defaults.timeZone,
    timeoutMs: defaults.timeoutMs,
  });

  assertInstanceAllowed(config.apiUrl, options);
  return config;
}

/** Bearer token issued by the sign-in page, unless the request brings a Clockify key in its header. */
function oauthToken(req: IncomingMessage): string | undefined {
  if (configHeader(req, "x-clockify-key")) return undefined;
  const token = bearerToken(req);
  return token && isOwnToken(token) ? token : undefined;
}

/**
 * Proves the key from the sign-in page. Whatever the address answers is
 * described, never quoted: anyone can open that page, and it must not become a
 * way to read other sites through this server.
 */
async function verifyLogin(credentials: ClockifyCredentials, options: HttpOptions): Promise<void> {
  if (credentials.url) {
    const address = normalizeApiUrl(credentials.url);
    const url = URL.canParse(address) ? new URL(address) : undefined;
    if (!url || url.username || url.password || url.search || url.hash) {
      throw new ConfigError("Enter just the Clockify address, such as https://api.clockify.me, or leave it empty.");
    }
  }
  const config = configFromCredentials(credentials, options);
  const { host } = new URL(config.apiUrl);

  const client = new ClockifyClient({ ...config, timeoutMs: Math.min(config.timeoutMs, SIGN_IN_TIMEOUT_MS) });
  let response: Response;
  try {
    response = await client.fetchRaw(client.url("/user"), { redirect: "manual" });
  } catch (error) {
    if (!(error instanceof ClockifyError)) throw error;
    throw new ConfigError(`Could not reach ${host}. Check the address, or try again in a moment.`);
  }

  const { status } = response;
  if (status === 401 || status === 403) {
    void response.body?.cancel();
    throw new ConfigError(`${host} did not accept this API key. It may be mistyped or replaced by a newer one.`);
  }
  const user = response.ok ? ((await response.json().catch(() => undefined)) as { id?: unknown } | undefined) : undefined;
  if (!response.ok) void response.body?.cancel();
  if (typeof user?.id !== "string") {
    throw new ConfigError(`${host} did not answer like Clockify (HTTP ${status}). Check the address.`);
  }
}

function assertInstanceAllowed(apiUrl: string, options: HttpOptions): void {
  const host = new URL(apiUrl).hostname.toLowerCase().replace(/\.$/, "");

  if (options.allowedInstances.length > 0) {
    const allowed = options.allowedInstances.some(
      (entry) => host === entry || host === new URL(normalizeApiUrl(entry)).hostname.toLowerCase(),
    );
    if (!allowed) {
      throw new ConfigError(
        `This deployment only serves ${options.allowedInstances.join(", ")}; ${host} is not allowed.`,
      );
    }
    return;
  }

  // Without an explicit allowlist, keep the public endpoint away from internal networks.
  if (PRIVATE_HOST.test(host)) {
    throw new ConfigError(
      `Refusing to connect to the private address ${host}. ` +
        "Run the server locally over stdio to reach an installation on a private network.",
    );
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRaw(req, MAX_BODY_BYTES);
  if (!raw) return undefined;
  return JSON.parse(raw);
}

/** Date of the last landing page change, for <lastmod> in the sitemap. */
async function landingModified(landingPath: string): Promise<string> {
  try {
    const { mtime } = await stat(landingPath);
    return mtime.toISOString().slice(0, 10);
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function sendText(
  req: IncomingMessage,
  res: ServerResponse,
  type: string,
  body: string | Buffer,
  maxAge: number,
): void {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": payload.byteLength,
    "Cache-Control": `public, max-age=${maxAge}`,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(req.method === "HEAD" ? undefined : payload);
}

/** JSON-RPC shaped error so MCP clients surface the reason instead of "connection failed". */
function sendRpcError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, {
    jsonrpc: "2.0",
    error: { code: status === 401 ? -32001 : -32000, message },
    id: null,
  });
}

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", header(req, "origin") ?? "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Last-Event-ID, Mcp-Session-Id, Mcp-Protocol-Version, " +
      "X-Clockify-Key, X-Clockify-Url, X-Clockify-Workspace-Id, X-Clockify-Workspace-Lock, " +
      "X-Clockify-Project-Id, X-Clockify-Read-Only, X-Clockify-Timezone, X-Clockify-Auth-Type",
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
  res.setHeader("Access-Control-Max-Age", "86400");
}

/**
 * Starts the hosted endpoint: the landing page on `/` and a stateless MCP
 * endpoint on `/mcp`, where every request carries its own API key or a
 * token from the OAuth sign-in that stands for it.
 */
export function startHttpServer(
  options: HttpOptions,
  log: (message: string) => void,
): ReturnType<typeof createServer> {
  const oauth =
    options.oauth && new OAuthServer(options.oauth, (credentials) => verifyLogin(credentials, options), log);

  const server = createServer((req, res) => {
    void handle(req, res, options, oauth, log).catch((error: unknown) => {
      log(`unhandled: ${(error as Error).message}`);
      if (!res.headersSent) sendRpcError(res, 500, "Internal server error");
    });
  });

  server.listen(options.port, options.host, () => {
    log(`listening on http://${options.host}:${options.port} (landing on /, MCP on /mcp)`);
  });
  return server;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: HttpOptions,
  oauth: OAuthServer | undefined,
  log: (message: string) => void,
): Promise<void> {
  applyCors(req, res);
  const url = new URL(req.url ?? "/", `http://${header(req, "host") ?? "localhost"}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }

  if (oauth && (await oauth.handle(req, res, url))) return;

  if (url.pathname === "/health") {
    sendJson(res, 200, { status: "ok" });
    return;
  }

  if (req.method === "GET" || req.method === "HEAD") {
    const asset = STATIC_ASSETS[url.pathname];
    if (asset) {
      try {
        const body = await readFile(resolve(options.assetsPath, asset.file));
        sendText(req, res, asset.type, body, asset.maxAge);
      } catch {
        sendJson(res, 404, { error: `Asset ${asset.file} not found` });
      }
      return;
    }

    if (url.pathname === "/robots.txt") {
      // The MCP endpoint holds nothing for a crawler, and /health would only
      // add a duplicate JSON page to the index.
      sendText(
        req,
        res,
        "text/plain; charset=utf-8",
        [
          "User-agent: *",
          "Disallow: /mcp",
          "Disallow: /oauth/",
          "Disallow: /health",
          "",
          `Sitemap: ${publicOrigin(req)}/sitemap.xml`,
          "",
        ].join("\n"),
        86400,
      );
      return;
    }

    if (url.pathname === "/sitemap.xml") {
      sendText(
        req,
        res,
        "application/xml; charset=utf-8",
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
          `  <url>\n    <loc>${publicOrigin(req)}/</loc>\n` +
          `    <lastmod>${await landingModified(options.landingPath)}</lastmod>\n` +
          "    <changefreq>weekly</changefreq>\n    <priority>1.0</priority>\n  </url>\n" +
          "</urlset>\n",
        3600,
      );
      return;
    }
  }

  // One canonical address for the page, so crawlers never see it twice.
  if (url.pathname === "/index.html") {
    res.writeHead(301, { Location: "/" }).end();
    return;
  }

  if (url.pathname === "/") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendRpcError(res, 405, "Method not allowed");
      return;
    }
    try {
      const page = await readFile(options.landingPath);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": page.byteLength,
        // Short and revalidated: the page is small, and a stale copy behind a CDN
        // hides a redeploy for as long as it lives.
        "Cache-Control": "public, max-age=60, must-revalidate",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
      });
      res.end(req.method === "HEAD" ? undefined : page);
    } catch {
      sendJson(res, 404, { error: "Landing page not found" });
    }
    return;
  }

  if (url.pathname !== "/mcp") {
    sendJson(res, 404, { error: "Not found. The MCP endpoint is /mcp." });
    return;
  }

  // Stateless transport: no session to resume, so only POST carries meaning.
  if (req.method !== "POST") {
    sendRpcError(res, 405, "Method not allowed. This endpoint is stateless; use POST.");
    return;
  }

  const unauthorized = (message: string, invalidToken = false) => {
    if (oauth) res.setHeader("WWW-Authenticate", oauth.challenge(req, invalidToken));
    sendRpcError(res, 401, message);
  };

  const token = oauth && oauthToken(req);
  const credentials = token ? await oauth.credentialsFor(token) : undefined;
  if (token && !credentials) {
    unauthorized("The access token is invalid or has expired. Sign in again.", true);
    return;
  }

  let config: Config;
  try {
    config = credentials ? configFromCredentials(credentials, options, req) : configFromRequest(req, options);
  } catch (error) {
    const message =
      error instanceof ConfigError
        ? error.message
        : `Invalid configuration: ${(error as Error).message}`;
    if (error instanceof ConfigError) unauthorized(message);
    else sendRpcError(res, 400, message);
    return;
  }

  let body: unknown;
  try {
    body = await readBody(req);
  } catch (error) {
    sendRpcError(res, 400, `Invalid request body: ${(error as Error).message}`);
    return;
  }

  const { server: mcpServer } = buildServer(config);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // Plain JSON replies rather than SSE: every tool here is a single request/response,
    // and buffering proxies in front of the deployment cannot break them.
    enableJsonResponse: true,
  });

  res.on("close", () => {
    void transport.close();
    void mcpServer.close();
  });

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    log(`request failed: ${(error as Error).message}`);
    if (!res.headersSent) sendRpcError(res, 502, (error as Error).message);
  }
}
