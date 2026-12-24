import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { httpOptionsFromEnv, startHttpServer } from "../dist/http.js";

const KEY = randomBytes(24).toString("base64url");
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const dataDir = mkdtempSync(join(tmpdir(), "clockify-mcp-test-"));
let clockify, clockifyUrl, http, base;

/** Just enough Clockify to tell a good key from a bad one. */
function fakeClockify() {
  return createServer((req, res) => {
    const reply = (status, body, headers = {}) =>
      res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
    if (req.url.startsWith("/moved/")) return reply(302, {}, { Location: "/api/v1/user" });
    if (req.url.startsWith("/other/")) return reply(200, { internal: "do-not-show" });
    if (req.headers["x-api-key"] !== KEY) return reply(401, { message: "Api key does not exist" });
    if (req.url === "/api/v1/user") {
      return reply(200, { id: "u1", name: "alice", activeWorkspace: "w1", settings: { timeZone: "UTC" } });
    }
    if (req.url === "/api/v1/workspaces/w1") return reply(200, { id: "w1", name: "Acme" });
    reply(404, { message: "Not found" });
  });
}

const listening = (server) => (server.listening ? undefined : new Promise((done) => server.once("listening", done)));

async function start(env = {}) {
  const server = startHttpServer(
    httpOptionsFromEnv({ PORT: "0", HOST: "127.0.0.1", CLOCKIFY_ALLOWED_INSTANCES: "127.0.0.1", ...env }),
    () => {},
  );
  await listening(server);
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

before(async () => {
  clockify = fakeClockify().listen(0, "127.0.0.1");
  await listening(clockify);
  clockifyUrl = `http://127.0.0.1:${clockify.address().port}`;
  ({ server: http, base } = await start({
    OAUTH_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    OAUTH_DATA_DIR: dataDir,
  }));
});

after(async () => {
  http.closeAllConnections();
  http.close();
  clockify.closeAllConnections();
  clockify.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const post = (path, body, headers = {}) =>
  fetch(base + path, { method: "POST", body, headers, redirect: "manual" });

const rpc = (method, params, headers = {}, origin = base) =>
  fetch(`${origin}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

const initialize = (headers, origin) =>
  rpc(
    "initialize",
    { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    headers,
    origin,
  );

async function register(redirect = CALLBACK) {
  const response = await post("/oauth/register", JSON.stringify({ client_name: "Claude", redirect_uris: [redirect] }), {
    "Content-Type": "application/json",
  });
  return { status: response.status, body: await response.json() };
}

function authorizeParams(clientId, extra = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "st&ate",
    resource: `${base}/mcp`,
    ...extra,
  };
  return { verifier, params };
}

async function signIn(extra = {}) {
  const clientId = (await register()).body.client_id;
  const { verifier, params } = authorizeParams(clientId);
  const response = await post(
    "/oauth/authorize",
    new URLSearchParams({ ...params, url: clockifyUrl, api_key: KEY, ...extra }),
  );
  assert.equal(response.status, 303);
  const location = new URL(response.headers.get("location"));
  assert.equal(location.origin + location.pathname, CALLBACK);
  assert.equal(location.searchParams.get("state"), "st&ate");
  const exchange = (over = {}) =>
    post(
      "/oauth/token",
      new URLSearchParams({
        grant_type: "authorization_code",
        code: location.searchParams.get("code"),
        client_id: clientId,
        redirect_uri: CALLBACK,
        code_verifier: verifier,
        ...over,
      }),
    );
  return { clientId, exchange };
}

const refresh = (clientId, token) =>
  post("/oauth/token", new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: clientId }));

test("a 401 leads to the metadata, and the metadata to the endpoints", async () => {
  const response = await initialize();
  assert.equal(response.status, 401);
  const pointer = /resource_metadata="([^"]+)"/.exec(response.headers.get("www-authenticate"))[1];
  const resource = await (await fetch(pointer)).json();
  assert.equal(resource.resource, `${base}/mcp`);
  assert.equal((await fetch(`${base}/.well-known/oauth-protected-resource`)).status, 200);
  const server = await (
    await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)
  ).json();
  assert.equal(server.issuer, base);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
});

test("registration accepts Claude and loopback, nobody else", async () => {
  assert.equal((await register()).status, 201);
  assert.equal((await register("http://localhost:3118/callback")).status, 201);
  for (const uri of [
    "https://evil.example/cb",
    "http://localhost.evil.example/cb",
    "http://localhost@evil.example/cb",
    "https://claude.ai.evil.example/api/mcp/auth_callback",
    "javascript:alert(1)",
  ]) {
    assert.equal((await register(uri)).body.error, "invalid_redirect_uri", uri);
  }
});

test("the page is shown only for a valid request and escapes its input", async () => {
  const clientId = (await register()).body.client_id;
  const open = (extra) =>
    fetch(`${base}/oauth/authorize?${new URLSearchParams(authorizeParams(clientId, extra).params)}`, {
      redirect: "manual",
    });
  const page = await open({ state: '"><script>x</script>' });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("access-control-allow-origin"), null);
  assert.doesNotMatch(await page.text(), /<script>/);

  assert.equal((await open({ client_id: "nope" })).status, 400);
  assert.equal((await open({ redirect_uri: "https://evil.example/" })).status, 400);
  const plain = await open({ code_challenge_method: "plain" });
  assert.equal(new URL(plain.headers.get("location")).searchParams.get("error"), "invalid_request");
  const foreign = await open({ resource: "https://other.example/mcp" });
  assert.equal(new URL(foreign.headers.get("location")).searchParams.get("error"), "invalid_target");
});

test("loopback clients may come back on another port", async () => {
  const clientId = (await register("http://localhost/callback")).body.client_id;
  const { params } = authorizeParams(clientId, { redirect_uri: "http://localhost:4999/callback" });
  assert.equal((await fetch(`${base}/oauth/authorize?${new URLSearchParams(params)}`)).status, 200);
});

test("a wrong key or address issues nothing and quotes nothing", async () => {
  const { params } = authorizeParams((await register()).body.client_id);
  for (const extra of [
    { api_key: "wrong-one" },
    { api_key: "" },
    { url: "https://10.0.0.1" },
    { url: "http://exa mple" },
    { url: `${clockifyUrl}/moved` },
    { url: `${clockifyUrl}/other` },
    { url: `${clockifyUrl}/api/v1/user?x=` },
  ]) {
    const response = await post(
      "/oauth/authorize",
      new URLSearchParams({ ...params, url: clockifyUrl, api_key: KEY, ...extra }),
    );
    assert.equal(response.status, 400, JSON.stringify(extra));
    const text = await response.text();
    assert.match(text, /role="alert"/);
    for (const hidden of [KEY, "wrong-one", "do-not-show"]) assert.ok(!text.includes(hidden));
  }
});

test("without an allowlist private addresses are refused", async () => {
  const open = await start({ CLOCKIFY_ALLOWED_INSTANCES: "" });
  try {
    for (const host of ["127.0.0.1", "localhost.", "10.1.2.3", "2130706433", "[::1]", "[::ffff:10.0.0.1]", "a.internal"]) {
      const response = await initialize({ "X-Clockify-Url": `http://${host}`, "X-Clockify-Key": KEY }, open.base);
      assert.equal(response.status, 401, host);
      assert.match(await response.text(), /private address/, host);
    }
    const headers = { "X-Clockify-Url": "https://clockify.example.com", "X-Clockify-Key": KEY };
    assert.equal((await initialize(headers, open.base)).status, 200);
  } finally {
    open.server.closeAllConnections();
    open.server.close();
  }
});

const callTool = async (name, args, headers) => JSON.stringify(await (await rpc("tools/call", { name, arguments: args }, headers)).json());

test("the token replaces the headers; nothing readable reaches the disk", async () => {
  const { exchange } = await signIn({ read_only: "true" });
  const tokens = await (await exchange()).json();
  const auth = { Authorization: `Bearer ${tokens.access_token}` };
  const response = await initialize(auth);
  assert.equal(response.status, 200);
  assert.ok((await response.json()).result.instructions.includes(clockifyUrl));
  assert.match(await callTool("clockify_whoami", {}, auth), /alice/);
  // Headers may still narrow what a sign-in reaches.
  const locked = { ...auth, "X-Clockify-Workspace-Id": "w1", "X-Clockify-Workspace-Lock": "true" };
  assert.match(await callTool("clockify_list_workspaces", {}, locked), /reaches beyond workspace w1/);
  // The stored key goes to its own address whatever the headers say.
  const elsewhere = { ...auth, "X-Clockify-Url": "https://evil.example", "X-Clockify-Read-Only": "false" };
  assert.match(await callTool("clockify_whoami", {}, elsewhere), /alice/);
  assert.match(
    await callTool("clockify_api_request", { method: "POST", path: "/workspaces/w1/projects" }, elsewhere),
    /read-only|READ_ONLY/i,
  );

  // A code works once.
  assert.equal((await (await exchange()).json()).error, "invalid_grant");

  for (const name of readdirSync(join(dataDir, "grants"))) {
    const stored = readFileSync(join(dataDir, "grants", name), "utf8");
    for (const secret of [KEY, clockifyUrl, tokens.access_token, tokens.refresh_token]) {
      assert.ok(!stored.includes(secret));
    }
  }
});

test("PKCE and the client binding are enforced", async () => {
  const wrongVerifier = await signIn();
  assert.equal((await (await wrongVerifier.exchange({ code_verifier: "x".repeat(43) })).json()).error, "invalid_grant");
  const otherClient = await signIn();
  const other = (await register()).body.client_id;
  assert.equal((await (await otherClient.exchange({ client_id: other })).json()).error, "invalid_grant");
});

test("refresh rotates, tolerates a retry, and treats a late replay as theft", async () => {
  const { clientId, exchange } = await signIn();
  const first = await (await exchange()).json();
  const second = await (await refresh(clientId, first.refresh_token)).json();
  assert.equal((await initialize({ Authorization: `Bearer ${second.access_token}` })).status, 200);
  assert.equal((await refresh(clientId, first.refresh_token)).status, 200);

  const file = join(dataDir, "grants", `${/_(\w{32})\./.exec(first.access_token)[1]}.json`);
  const grant = JSON.parse(readFileSync(file, "utf8"));
  for (const token of grant.refresh) if (token.usedAt) token.usedAt -= 3_600_000;
  writeFileSync(file, JSON.stringify(grant));
  assert.equal((await (await refresh(clientId, first.refresh_token)).json()).error, "invalid_grant");
  const dead = await initialize({ Authorization: `Bearer ${second.access_token}` });
  assert.equal(dead.status, 401);
  assert.match(dead.headers.get("www-authenticate"), /invalid_token/);
});

test("revoking deletes the sign-in", async () => {
  const { exchange } = await signIn();
  const tokens = await (await exchange()).json();
  assert.equal((await post("/oauth/revoke", new URLSearchParams({ token: tokens.refresh_token }))).status, 200);
  assert.equal((await initialize({ Authorization: `Bearer ${tokens.access_token}` })).status, 401);
});

test("X-Clockify-* headers and a Bearer key still work, with and without OAuth", async () => {
  const headers = { "X-Clockify-Url": clockifyUrl, "X-Clockify-Key": KEY };
  const bearer = { "X-Clockify-Url": clockifyUrl, Authorization: `Bearer ${KEY}` };
  const plain = await start();
  try {
    for (const origin of [base, plain.base]) {
      for (const way of [headers, bearer]) {
        assert.equal((await initialize(way, origin)).status, 200);
        const call = await rpc("tools/call", { name: "clockify_whoami", arguments: {} }, way, origin);
        assert.match(await call.text(), /alice/);
      }
    }
    const refused = await initialize({}, plain.base);
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get("www-authenticate"), null);
    assert.equal((await fetch(`${plain.base}/.well-known/oauth-protected-resource`)).status, 404);
  } finally {
    plain.server.closeAllConnections();
    plain.server.close();
  }
});
