import { test } from "node:test";
import { strict as assert } from "node:assert";
import http from "node:http";
import { Effect } from "effect";
import { handleRequestEffect } from "../src/http/handle-request.ts";
import { requestLiveLayer } from "../src/main.ts";
import {
  DEFAULT_USER_AGENT,
  buildSmokeHeaders,
  formatSmokeReport,
  joinSmokeUrl,
  parseSmokeOptions,
  redactTargetUrl,
  runPostDeploySmoke,
  sanitizeRedirectLocation,
} from "../scripts/smoke-post-deploy.mjs";

const HEALTH_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

const HEALTH_BODY = {
  ok: true,
  service: "satispay-ynab-import",
  mode: "ready",
  formats: ["xlsx"],
  upload: ["raw", "multipart"],
  routes: ["/inspect", "/preview", "/prepare", "/import", "/ynab/accounts"],
};

function makeHealthyFetch(recorded = []) {
  return async (url, init) => {
    recorded.push({ url: String(url), method: init.method, headers: init.headers, init });
    const pathname = new URL(url).pathname;
    if (init.method === "GET" && pathname === "/health") {
      return new Response(JSON.stringify(HEALTH_BODY), { status: 200, headers: HEALTH_HEADERS });
    }
    if (init.method === "GET" && pathname === "/import") {
      return new Response(JSON.stringify({ ok: false, error: "Not found" }), {
        status: 404,
        headers: HEALTH_HEADERS,
      });
    }
    if (
      (init.method === "GET" && pathname === "/ynab/accounts") ||
      (init.method === "POST" && pathname === "/import")
    ) {
      return new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), {
        status: 401,
        headers: HEALTH_HEADERS,
      });
    }
    return new Response(JSON.stringify({ ok: false, error: "Unexpected" }), {
      status: 500,
      headers: HEALTH_HEADERS,
    });
  };
}

function makeOverrideFetch(method, pathname, responseFactory) {
  const healthy = makeHealthyFetch();
  let overrideCalls = 0;
  return {
    get calls() {
      return overrideCalls;
    },
    fetchFn: async (url, init) => {
      if (init.method === method && new URL(url).pathname === pathname) {
        overrideCalls++;
        return responseFactory();
      }
      return healthy(url, init);
    },
  };
}

test("smoke sends custom User-Agent, Accept JSON and manual redirect without printing the target URL", async () => {
  const recorded = [];
  const report = await runPostDeploySmoke(
    {
      baseUrl: "https://secret-worker.example.invalid/",
      userAgent: "custom-smoke/2.0",
      attempts: 2,
      delayMs: 10,
      timeoutMs: 1000,
    },
    { fetchFn: makeHealthyFetch(recorded), sleepFn: async () => {} },
  );

  assert.equal(report.ok, true);
  assert.equal(report.baseUrl, "https://secret-worker.example.invalid");
  assert.equal(report.checks.length, 4);
  assert.equal(recorded.length, 4);

  for (const call of recorded) {
    assert.equal(call.headers["User-Agent"], "custom-smoke/2.0");
    assert.equal(call.headers.Accept, "application/json");
    assert.deepEqual(Object.keys(call.headers).sort(), ["Accept", "User-Agent"]);
    assert.equal(call.init.redirect, "manual");
    assert.ok(call.init.signal instanceof AbortSignal);
  }

  const output = formatSmokeReport(report);
  assert.equal(output.includes("secret-worker.example.invalid"), false);
  assert.match(output, /^Post-deploy smoke target: \[redacted\]/);
  assert.match(output, /Summary: 4\/4 checks passed\./);
});

test("smoke passes directly against the Worker handleRequestEffect without mutating state", async () => {
  const env = {
    UPLOAD_TOKEN: "synthetic-upload-secret",
    YNAB_WRITE_ENABLED: "false",
  };
  let ynabCalls = 0;
  const workerFetch = async (url, init) => {
    const request = new Request(url, { method: init.method, headers: init.headers });
    return Effect.runPromise(
      handleRequestEffect(request).pipe(
        Effect.provide(
          requestLiveLayer(env, async () => {
            ynabCalls++;
            throw new Error("Smoke must never reach YNAB");
          }),
        ),
      ),
    );
  };

  const report = await runPostDeploySmoke(
    { baseUrl: "https://local.invalid", attempts: 1, delayMs: 0 },
    { fetchFn: workerFetch, sleepFn: async () => {} },
  );

  assert.equal(report.ok, true);
  assert.equal(ynabCalls, 0);
  assert.deepEqual(
    report.checks.map((check) => [check.method, check.path, check.status, check.ok]),
    [
      ["GET", "/health", 200, true],
      ["GET", "/import", 404, true],
      ["GET", "/ynab/accounts", 401, true],
      ["POST", "/import", 401, true],
    ],
  );
});

test("smoke retries transient 503 and network errors with exponential backoff until recovery", async () => {
  const delays = [];
  const healthy = makeHealthyFetch();
  let healthAttempts = 0;
  let accountsAttempts = 0;

  const flakyFetch = async (url, init) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/health") {
      healthAttempts++;
      if (healthAttempts === 1) throw new TypeError("socket hang up");
      if (healthAttempts === 2) return new Response("propagating", { status: 503 });
    }
    if (pathname === "/ynab/accounts") {
      accountsAttempts++;
      if (accountsAttempts === 1) return new Response("bad gateway", { status: 502 });
    }
    return healthy(url, init);
  };

  const report = await runPostDeploySmoke(
    { baseUrl: "https://worker.example.invalid", attempts: 4, delayMs: 100, timeoutMs: 1000 },
    {
      fetchFn: flakyFetch,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    },
  );

  assert.equal(report.ok, true);
  assert.equal(report.checks[0].attempts, 3);
  assert.equal(report.checks[2].attempts, 2);
  assert.deepEqual(delays, [100, 200, 100]);
});

test("smoke fails after exhausting retries on persistent 503 using real SMOKE_CHECKS", async () => {
  const delays = [];
  const stub = makeOverrideFetch(
    "GET",
    "/health",
    () => new Response("unavailable", { status: 503 }),
  );
  const report = await runPostDeploySmoke(
    { baseUrl: "https://worker.example.invalid", attempts: 3, delayMs: 50, timeoutMs: 1000 },
    {
      fetchFn: stub.fetchFn,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    },
  );

  assert.equal(report.ok, false);
  const health = report.checks.find((entry) => entry.name === "health");
  assert.equal(health.ok, false);
  assert.equal(health.attempts, 3);
  assert.equal(health.status, 503);
  assert.match(health.error, /Expected HTTP 200, got HTTP 503/);
  assert.deepEqual(delays, [50, 100]);
});

test("real SMOKE_CHECKS fail fast on Cloudflare 1010, sanitized redirects, content-type, security headers, and health contract drift", async () => {
  const cases = [
    {
      label: "Cloudflare 1010 edge block",
      response: () => new Response("error code: 1010", { status: 403 }),
      expectedPattern: /1010.*User-Agent/i,
    },
    {
      label: "302 redirect strips userinfo, query and fragment secrets",
      response: () =>
        new Response("", {
          status: 302,
          headers: {
            location: "https://user:pass@auth.example.invalid/login?x=1#access_token=TOPSECRET",
          },
        }),
      expectedPattern: /redirect HTTP 302 -> https:\/\/auth\.example\.invalid\/login \(redirect/,
      forbidden: ["TOPSECRET", "user:pass", "x=1", "access_token", "worker.example.invalid"],
    },
    {
      label: "302 same-origin redirect omits the target origin",
      response: () =>
        new Response("", {
          status: 302,
          headers: {
            location: "https://worker.example.invalid/login?next=/import#frag",
          },
        }),
      expectedPattern: /redirect HTTP 302 -> \/login \(redirect/,
      forbidden: ["worker.example.invalid", "next=", "frag"],
    },
    {
      label: "404 on /health",
      response: () =>
        new Response(JSON.stringify({ ok: false, error: "Not found" }), {
          status: 404,
          headers: HEALTH_HEADERS,
        }),
      expectedPattern: /Expected HTTP 200, got HTTP 404/,
    },
    {
      label: "non-JSON content-type on /health",
      response: () =>
        new Response(JSON.stringify(HEALTH_BODY), {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        }),
      expectedPattern: /Expected application\/json content-type/,
    },
    {
      label: "invalid JSON body on /health",
      response: () =>
        new Response("<html>not json</html>", { status: 200, headers: HEALTH_HEADERS }),
      expectedPattern: /not valid JSON/,
    },
    {
      label: "missing Cache-Control: no-store on /health",
      response: () =>
        new Response(JSON.stringify(HEALTH_BODY), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Content-Type-Options": "nosniff",
          },
        }),
      expectedPattern: /Cache-Control: no-store/,
    },
    {
      label: "missing X-Content-Type-Options: nosniff on /health",
      response: () =>
        new Response(JSON.stringify(HEALTH_BODY), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          },
        }),
      expectedPattern: /X-Content-Type-Options: nosniff/,
    },
    {
      label: "array JSON instead of object on /health",
      response: () => new Response("[]", { status: 200, headers: HEALTH_HEADERS }),
      expectedPattern: /Health response must be a JSON object/,
    },
    {
      label: "wrong ok flag on /health",
      response: () =>
        new Response(JSON.stringify({ ...HEALTH_BODY, ok: false }), {
          status: 200,
          headers: HEALTH_HEADERS,
        }),
      expectedPattern: /Expected ok=true/,
    },
    {
      label: "wrong service name on /health",
      response: () =>
        new Response(JSON.stringify({ ...HEALTH_BODY, service: "wrong-worker" }), {
          status: 200,
          headers: HEALTH_HEADERS,
        }),
      expectedPattern: /Expected service="satispay-ynab-import"/,
    },
    {
      label: "wrong mode on /health",
      response: () =>
        new Response(JSON.stringify({ ...HEALTH_BODY, mode: "maintenance" }), {
          status: 200,
          headers: HEALTH_HEADERS,
        }),
      expectedPattern: /Expected mode="ready"/,
    },
    {
      label: "formats missing xlsx on /health",
      response: () =>
        new Response(JSON.stringify({ ...HEALTH_BODY, formats: ["csv"] }), {
          status: 200,
          headers: HEALTH_HEADERS,
        }),
      expectedPattern: /Expected formats to include "xlsx"/,
    },
    {
      label: "routes missing /import on /health",
      response: () =>
        new Response(
          JSON.stringify({
            ...HEALTH_BODY,
            routes: ["/inspect", "/preview", "/prepare", "/ynab/accounts"],
          }),
          { status: 200, headers: HEALTH_HEADERS },
        ),
      expectedPattern: /Expected routes to include/,
    },
  ];

  for (const scenario of cases) {
    const stub = makeOverrideFetch("GET", "/health", scenario.response);
    const report = await runPostDeploySmoke(
      { baseUrl: "https://worker.example.invalid", attempts: 4, delayMs: 100 },
      {
        fetchFn: stub.fetchFn,
        sleepFn: async () => {
          throw new Error(`Should not retry: ${scenario.label}`);
        },
      },
    );
    assert.equal(report.ok, false, scenario.label);
    const health = report.checks.find((entry) => entry.name === "health");
    assert.equal(health.ok, false, scenario.label);
    assert.equal(stub.calls, 1, scenario.label);
    assert.match(health.error, scenario.expectedPattern, scenario.label);
    const formatted = formatSmokeReport(report);
    for (const secret of scenario.forbidden ?? []) {
      assert.equal(health.error.includes(secret), false, `${scenario.label} leaked ${secret}`);
      assert.equal(
        formatted.includes(secret),
        false,
        `${scenario.label} formatted leaked ${secret}`,
      );
    }
  }
});

test("real SMOKE_CHECKS validate error envelopes and status on /import and /ynab/accounts", async () => {
  const cases = [
    {
      label: "accounts returns 200 instead of 401",
      method: "GET",
      path: "/ynab/accounts",
      checkName: "accounts-auth-gate",
      response: () =>
        new Response(JSON.stringify({ ok: true, matches: [] }), {
          status: 200,
          headers: HEALTH_HEADERS,
        }),
      expectedPattern: /Expected HTTP 401, got HTTP 200/,
    },
    {
      label: "accounts 401 has ok:true",
      method: "GET",
      path: "/ynab/accounts",
      checkName: "accounts-auth-gate",
      response: () =>
        new Response(JSON.stringify({ ok: true, error: "Unauthorized" }), {
          status: 401,
          headers: HEALTH_HEADERS,
        }),
      expectedPattern: /Expected ok=false/,
    },
    {
      label: "POST /import 401 has wrong error string",
      method: "POST",
      path: "/import",
      checkName: "import-auth-gate",
      response: () =>
        new Response(JSON.stringify({ ok: false, error: "Forbidden" }), {
          status: 401,
          headers: HEALTH_HEADERS,
        }),
      expectedPattern: /Expected error="Unauthorized"/,
    },
    {
      label: "GET /import 404 has array instead of object",
      method: "GET",
      path: "/import",
      checkName: "method-not-matched",
      response: () => new Response("[]", { status: 404, headers: HEALTH_HEADERS }),
      expectedPattern: /Error response must be a JSON object/,
    },
  ];

  for (const scenario of cases) {
    const stub = makeOverrideFetch(scenario.method, scenario.path, scenario.response);
    const report = await runPostDeploySmoke(
      { baseUrl: "https://worker.example.invalid", attempts: 2, delayMs: 10 },
      { fetchFn: stub.fetchFn, sleepFn: async () => {} },
    );
    assert.equal(report.ok, false, scenario.label);
    const failed = report.checks.find((entry) => entry.name === scenario.checkName);
    assert.equal(failed.ok, false, scenario.label);
    assert.equal(stub.calls, 1, scenario.label);
    assert.match(failed.error, scenario.expectedPattern, scenario.label);
  }
});

test("timeout aborts when a real HTTP server sends 200 headers immediately but stalls the response body", async () => {
  const openSockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, HEALTH_HEADERS);
      res.write('{"ok":true');
      // Deliberately never call res.end() to simulate a stalled response body.
      return;
    }
    if (req.method === "GET" && req.url === "/import") {
      res.writeHead(404, HEALTH_HEADERS);
      res.end(JSON.stringify({ ok: false, error: "Not found" }));
      return;
    }
    res.writeHead(401, HEALTH_HEADERS);
    res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
  });
  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const startedAt = Date.now();
  try {
    const report = await runPostDeploySmoke({
      baseUrl: `http://127.0.0.1:${port}`,
      attempts: 1,
      delayMs: 0,
      timeoutMs: 120,
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(report.ok, false);
    const health = report.checks.find((entry) => entry.name === "health");
    assert.equal(health.ok, false);
    assert.equal(health.status, null);
    assert.match(health.error, /Timeout after 120ms|aborted/i);
    assert.equal(elapsedMs < 2000, true, `Expected fast abort within timeout, took ${elapsedMs}ms`);
  } finally {
    for (const socket of openSockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("network error messages and invalid target URL errors never leak the target host", async () => {
  const report = await runPostDeploySmoke(
    {
      baseUrl: "https://secret-prod.example.invalid/",
      attempts: 1,
      delayMs: 0,
      timeoutMs: 1000,
    },
    {
      fetchFn: async () => {
        throw new Error(
          "getaddrinfo ENOTFOUND SECRET-PROD.EXAMPLE.INVALID while requesting https://secret-prod.example.invalid/health",
        );
      },
      sleepFn: async () => {},
    },
  );

  assert.equal(report.ok, false);
  const formatted = formatSmokeReport(report);
  assert.equal(formatted.toLowerCase().includes("secret-prod.example.invalid"), false);
  assert.match(formatted, /ENOTFOUND \[redacted\]/);

  assert.throws(
    () => parseSmokeOptions(["--base-url", "not-a-valid-secret-host"], {}),
    (error) => {
      assert.match(error.message, /^Invalid target URL\.$/);
      assert.equal(error.message.includes("not-a-valid-secret-host"), false);
      return true;
    },
  );

  assert.equal(
    redactTargetUrl(
      "connect failed https://secret.example.invalid:8443/health (secret.example.invalid)",
      "https://secret.example.invalid:8443/",
    ),
    "connect failed [redacted]/health ([redacted])",
  );
});

test("sanitizeRedirectLocation removes userinfo, query, fragments, and same-origin target host", () => {
  assert.equal(
    sanitizeRedirectLocation(
      "https://user:pass@auth.example.invalid/login?x=1#access_token=TOPSECRET",
      "https://worker.example.invalid",
    ),
    "https://auth.example.invalid/login",
  );
  assert.equal(
    sanitizeRedirectLocation("/auth/callback?code=abc#frag", "https://worker.example.invalid"),
    "/auth/callback",
  );
  assert.equal(
    sanitizeRedirectLocation(
      "https://worker.example.invalid/auth/callback?code=abc#frag",
      "https://worker.example.invalid",
    ),
    "/auth/callback",
  );
  assert.equal(
    sanitizeRedirectLocation("https://user:pass@bad host/path?q=1#frag", "not a url"),
    "https://bad host/path",
  );
  assert.equal(
    sanitizeRedirectLocation(
      "https://user:pass@worker.example.invalid bad/path?q=1#frag",
      "https://worker.example.invalid",
    ),
    "[redacted] bad/path",
  );
});

test("CLI option parsing validates missing flag values and supports --url= form", () => {
  const parsed = parseSmokeOptions(
    ["--url=https://example.invalid/prefix/", "--attempts", "2"],
    {},
  );
  assert.equal(parsed.baseUrl, "https://example.invalid/prefix");
  assert.equal(parsed.userAgent, DEFAULT_USER_AGENT);
  assert.equal(parsed.attempts, 2);
  assert.equal(joinSmokeUrl(parsed.baseUrl, "/health"), "https://example.invalid/prefix/health");
  assert.deepEqual(buildSmokeHeaders(parsed), {
    "User-Agent": DEFAULT_USER_AGENT,
    Accept: "application/json",
  });

  for (const flag of [
    "--base-url",
    "--url",
    "--user-agent",
    "--attempts",
    "--delay-ms",
    "--timeout-ms",
  ]) {
    assert.throws(
      () => parseSmokeOptions(["https://example.invalid", flag], {}),
      new RegExp(`Missing value for ${flag}`),
    );
  }
  assert.throws(() => parseSmokeOptions([], {}), /Missing target URL/);
  assert.throws(
    () => parseSmokeOptions(["--base-url", "ftp://example.invalid"], {}),
    /Unsupported URL protocol/,
  );
  assert.throws(
    () => parseSmokeOptions(["--base-url", "https://user:pass@example.invalid"], {}),
    /embedded credentials/,
  );
  assert.throws(
    () => parseSmokeOptions(["--base-url", "https://example.invalid?x=1"], {}),
    /query parameters/,
  );
  assert.throws(
    () => parseSmokeOptions(["--base-url", "https://example.invalid", "--user-agent", "   "], {}),
    /User-Agent/,
  );
});
