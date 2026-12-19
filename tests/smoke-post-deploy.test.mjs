import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Effect } from "effect";
import { handleRequestEffect } from "../src/http/handle-request.ts";
import { requestLiveLayer } from "../src/main.ts";
import {
  DEFAULT_USER_AGENT,
  buildSmokeHeaders,
  formatSmokeReport,
  joinSmokeUrl,
  parseSmokeOptions,
  runPostDeploySmoke,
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

test("smoke sends custom User-Agent, Accept JSON, manual redirect and optional CF Access headers without leaking secrets", async () => {
  const recorded = [];
  const secretId = "cf-id-do-not-print";
  const secretValue = "cf-secret-do-not-print";
  const report = await runPostDeploySmoke(
    {
      baseUrl: "https://worker.example.invalid/",
      userAgent: "custom-smoke/2.0",
      attempts: 2,
      delayMs: 10,
      timeoutMs: 1000,
      cfAccessClientId: secretId,
      cfAccessClientSecret: secretValue,
    },
    { fetchFn: makeHealthyFetch(recorded), sleepFn: async () => {} },
  );

  assert.equal(report.ok, true);
  assert.equal(report.baseUrl, "https://worker.example.invalid");
  assert.equal(report.checks.length, 4);
  assert.equal(recorded.length, 4);

  for (const call of recorded) {
    assert.equal(call.headers["User-Agent"], "custom-smoke/2.0");
    assert.equal(call.headers.Accept, "application/json");
    assert.equal(call.headers["CF-Access-Client-Id"], secretId);
    assert.equal(call.headers["CF-Access-Client-Secret"], secretValue);
    assert.equal(call.init.redirect, "manual");
    assert.ok(call.init.signal instanceof AbortSignal);
  }

  const output = formatSmokeReport(report);
  assert.equal(output.includes(secretId), false);
  assert.equal(output.includes(secretValue), false);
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

test("smoke fails after exhausting retries on persistent 503", async () => {
  const delays = [];
  const report = await runPostDeploySmoke(
    { baseUrl: "https://worker.example.invalid", attempts: 3, delayMs: 50, timeoutMs: 1000 },
    {
      fetchFn: async () => new Response("unavailable", { status: 503 }),
      sleepFn: async (ms) => {
        delays.push(ms);
      },
      checks: [
        {
          name: "health",
          method: "GET",
          path: "/health",
          expectedStatus: 200,
          validate: () => null,
        },
      ],
    },
  );

  assert.equal(report.ok, false);
  assert.equal(report.checks[0].attempts, 3);
  assert.equal(report.checks[0].status, 503);
  assert.match(report.checks[0].error, /Expected HTTP 200, got HTTP 503/);
  assert.deepEqual(delays, [50, 100]);
});

test("smoke fails fast without retrying Cloudflare 403 error 1010, unexpected redirects, or broken auth gates", async () => {
  const cases = [
    {
      label: "Cloudflare 1010 edge block",
      response: () => new Response("error code: 1010", { status: 403 }),
      expectedPattern: /1010.*User-Agent/i,
    },
    {
      label: "unexpected 302 redirect (manual redirect)",
      response: () =>
        new Response("", {
          status: 302,
          headers: { location: "https://team.cloudflareaccess.com/login?token=secret" },
        }),
      expectedPattern: /redirect HTTP 302 -> https:\/\/team\.cloudflareaccess\.com\/login/,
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
      label: "missing security headers on /health",
      response: () =>
        new Response(JSON.stringify(HEALTH_BODY), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      expectedPattern: /Cache-Control: no-store/,
    },
    {
      label: "invalid JSON body",
      response: () =>
        new Response("<html>not json</html>", { status: 200, headers: HEALTH_HEADERS }),
      expectedPattern: /not valid JSON/,
    },
  ];

  for (const scenario of cases) {
    let calls = 0;
    const report = await runPostDeploySmoke(
      { baseUrl: "https://worker.example.invalid", attempts: 4, delayMs: 100 },
      {
        fetchFn: async () => {
          calls++;
          return scenario.response();
        },
        sleepFn: async () => {
          throw new Error(`Should not retry: ${scenario.label}`);
        },
        checks: [
          {
            name: "health",
            method: "GET",
            path: "/health",
            expectedStatus: 200,
            validate: (response, body) => {
              if (!(response.headers.get("cache-control") ?? "").includes("no-store")) {
                return "Expected Cache-Control: no-store";
              }
              return body.ok === true ? null : "Expected ok=true";
            },
          },
        ],
      },
    );
    assert.equal(report.ok, false, scenario.label);
    assert.equal(calls, 1, scenario.label);
    assert.match(report.checks[0].error, scenario.expectedPattern, scenario.label);
    assert.equal(report.checks[0].error.includes("token=secret"), false, scenario.label);
  }
});

test("smoke fails when a protected route unexpectedly returns 200 instead of 401", async () => {
  const healthy = makeHealthyFetch();
  const report = await runPostDeploySmoke(
    { baseUrl: "https://worker.example.invalid", attempts: 2, delayMs: 10 },
    {
      fetchFn: async (url, init) => {
        if (new URL(url).pathname === "/ynab/accounts") {
          return new Response(JSON.stringify({ ok: true, accounts: [] }), {
            status: 200,
            headers: HEALTH_HEADERS,
          });
        }
        return healthy(url, init);
      },
      sleepFn: async () => {},
    },
  );

  assert.equal(report.ok, false);
  const failed = report.checks.find((check) => check.name === "accounts-auth-gate");
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 200);
  assert.equal(failed.attempts, 1);
  assert.match(failed.error, /Expected HTTP 401, got HTTP 200/);
});

test("option parsing and header builder validate inputs cleanly", () => {
  const parsed = parseSmokeOptions(
    ["--base-url", "https://example.invalid/prefix/", "--attempts", "2"],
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
  assert.throws(
    () =>
      parseSmokeOptions(["--base-url", "https://example.invalid"], {
        CF_ACCESS_CLIENT_ID: "only-id",
      }),
    /CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET/,
  );
});
