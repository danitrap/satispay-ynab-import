/**
 * Non-destructive post-deploy smoke test for the satispay-ynab-import Worker.
 *
 * Verifies the live Worker through Cloudflare without mutating remote state:
 *   1. GET /health        -> 200 + ready JSON contract + security headers
 *   2. GET /import        -> 404 JSON (wrong method rejected before auth)
 *   3. GET /ynab/accounts -> 401 JSON (protected read route rejects anonymous caller)
 *   4. POST /import       -> 401 JSON (protected write route rejects anonymous caller)
 *
 * Usage:
 *   SMOKE_BASE_URL="https://<worker>.workers.dev" node scripts/smoke-post-deploy.mjs
 *   node scripts/smoke-post-deploy.mjs --base-url "https://<worker>.workers.dev"
 */
import { pathToFileURL } from "node:url";

export const DEFAULT_USER_AGENT = "satispay-ynab-import-smoke/1.0";
export const DEFAULT_ATTEMPTS = 4;
export const DEFAULT_DELAY_MS = 2_000;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const EXPECTED_HEALTH_ROUTES = [
  "/inspect",
  "/preview",
  "/prepare",
  "/import",
  "/ynab/accounts",
];

function parsePositiveInt(raw, name, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

function parseNonNegativeInt(raw, name, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return parsed;
}

export function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) {
    throw new Error("Missing target URL. Provide --base-url or set SMOKE_BASE_URL / WORKER_URL.");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid target URL: ${trimmed}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Target URL must not contain embedded credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Target URL must not contain query parameters or fragments.");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function joinSmokeUrl(baseUrl, path) {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
}

function normalizeCfAccessCredentials(rawClientId, rawClientSecret, baseUrl) {
  const cfAccessClientId = String(rawClientId ?? "").trim() || undefined;
  const cfAccessClientSecret = String(rawClientSecret ?? "").trim() || undefined;
  if (Boolean(cfAccessClientId) !== Boolean(cfAccessClientSecret)) {
    throw new Error(
      "CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must either both be set or both be omitted.",
    );
  }
  if (cfAccessClientId && cfAccessClientSecret && new URL(baseUrl).protocol !== "https:") {
    throw new Error("Cloudflare Access credentials require an https:// target URL.");
  }
  return cfAccessClientId && cfAccessClientSecret ? { cfAccessClientId, cfAccessClientSecret } : {};
}

function normalizeSmokeOptions(rawOptions) {
  const baseUrl = normalizeBaseUrl(rawOptions.baseUrl);
  const userAgent = String(rawOptions.userAgent ?? DEFAULT_USER_AGENT).trim();
  if (!userAgent) {
    throw new Error("User-Agent must be a non-empty string.");
  }
  const credentials = normalizeCfAccessCredentials(
    rawOptions.cfAccessClientId,
    rawOptions.cfAccessClientSecret,
    baseUrl,
  );
  return {
    baseUrl,
    userAgent,
    attempts: parsePositiveInt(rawOptions.attempts, "attempts", DEFAULT_ATTEMPTS),
    delayMs: parseNonNegativeInt(rawOptions.delayMs, "delayMs", DEFAULT_DELAY_MS),
    timeoutMs: parsePositiveInt(rawOptions.timeoutMs, "timeoutMs", DEFAULT_TIMEOUT_MS),
    ...credentials,
  };
}

function requireFlagValue(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return argv[index + 1];
}

export function parseSmokeOptions(argv = process.argv.slice(2), env = process.env) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--base-url" || token === "--url") {
      args.baseUrl = requireFlagValue(argv, i, token);
      i++;
    } else if (token.startsWith("--base-url=")) {
      args.baseUrl = token.slice("--base-url=".length);
    } else if (token.startsWith("--url=")) {
      args.baseUrl = token.slice("--url=".length);
    } else if (token === "--user-agent") {
      args.userAgent = requireFlagValue(argv, i, token);
      i++;
    } else if (token.startsWith("--user-agent=")) {
      args.userAgent = token.slice("--user-agent=".length);
    } else if (token === "--attempts") {
      args.attempts = requireFlagValue(argv, i, token);
      i++;
    } else if (token.startsWith("--attempts=")) {
      args.attempts = token.slice("--attempts=".length);
    } else if (token === "--delay-ms") {
      args.delayMs = requireFlagValue(argv, i, token);
      i++;
    } else if (token.startsWith("--delay-ms=")) {
      args.delayMs = token.slice("--delay-ms=".length);
    } else if (token === "--timeout-ms") {
      args.timeoutMs = requireFlagValue(argv, i, token);
      i++;
    } else if (token.startsWith("--timeout-ms=")) {
      args.timeoutMs = token.slice("--timeout-ms=".length);
    } else if (!token.startsWith("-") && args.baseUrl === undefined) {
      args.baseUrl = token;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return normalizeSmokeOptions({
    baseUrl: args.baseUrl ?? env.SMOKE_BASE_URL ?? env.WORKER_URL,
    userAgent: args.userAgent ?? env.SMOKE_USER_AGENT ?? DEFAULT_USER_AGENT,
    attempts: args.attempts ?? env.SMOKE_ATTEMPTS,
    delayMs: args.delayMs ?? env.SMOKE_DELAY_MS,
    timeoutMs: args.timeoutMs ?? env.SMOKE_TIMEOUT_MS,
    cfAccessClientId: env.CF_ACCESS_CLIENT_ID,
    cfAccessClientSecret: env.CF_ACCESS_CLIENT_SECRET,
  });
}

export function buildSmokeHeaders(options) {
  const userAgent = String(options.userAgent ?? "").trim();
  if (!userAgent) {
    throw new Error("User-Agent must be a non-empty string.");
  }
  const cfAccessClientId = String(options.cfAccessClientId ?? "").trim() || undefined;
  const cfAccessClientSecret = String(options.cfAccessClientSecret ?? "").trim() || undefined;
  if (Boolean(cfAccessClientId) !== Boolean(cfAccessClientSecret)) {
    throw new Error(
      "CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must either both be set or both be omitted.",
    );
  }
  const headers = {
    "User-Agent": userAgent,
    Accept: "application/json",
  };
  if (cfAccessClientId && cfAccessClientSecret) {
    headers["CF-Access-Client-Id"] = cfAccessClientId;
    headers["CF-Access-Client-Secret"] = cfAccessClientSecret;
  }
  return headers;
}

function validateJsonContentType(response) {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return `Expected application/json content-type, got "${contentType || "(missing)"}"`;
  }
  return null;
}

function validateHealthResponse(response, body) {
  const cacheControl = (response.headers.get("cache-control") ?? "").toLowerCase();
  if (!cacheControl.includes("no-store")) {
    return `Expected Cache-Control: no-store, got "${cacheControl || "(missing)"}"`;
  }
  const nosniff = (response.headers.get("x-content-type-options") ?? "").toLowerCase();
  if (nosniff !== "nosniff") {
    return `Expected X-Content-Type-Options: nosniff, got "${nosniff || "(missing)"}"`;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Health response must be a JSON object";
  }
  if (body.ok !== true) return `Expected ok=true, got ${JSON.stringify(body.ok)}`;
  if (body.service !== "satispay-ynab-import") {
    return `Expected service="satispay-ynab-import", got ${JSON.stringify(body.service)}`;
  }
  if (body.mode !== "ready") return `Expected mode="ready", got ${JSON.stringify(body.mode)}`;
  if (!Array.isArray(body.formats) || !body.formats.includes("xlsx")) {
    return `Expected formats to include "xlsx", got ${JSON.stringify(body.formats)}`;
  }
  if (
    !Array.isArray(body.routes) ||
    EXPECTED_HEALTH_ROUTES.some((route) => !body.routes.includes(route))
  ) {
    return `Expected routes to include ${JSON.stringify(EXPECTED_HEALTH_ROUTES)}, got ${JSON.stringify(body.routes)}`;
  }
  return null;
}

function validateErrorEnvelope(expectedError) {
  return (_response, body) => {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return "Error response must be a JSON object";
    }
    if (body.ok !== false) return `Expected ok=false, got ${JSON.stringify(body.ok)}`;
    if (body.error !== expectedError) {
      return `Expected error=${JSON.stringify(expectedError)}, got ${JSON.stringify(body.error)}`;
    }
    return null;
  };
}

export const SMOKE_CHECKS = [
  {
    name: "health",
    method: "GET",
    path: "/health",
    expectedStatus: 200,
    validate: validateHealthResponse,
  },
  {
    name: "method-not-matched",
    method: "GET",
    path: "/import",
    expectedStatus: 404,
    validate: validateErrorEnvelope("Not found"),
  },
  {
    name: "accounts-auth-gate",
    method: "GET",
    path: "/ynab/accounts",
    expectedStatus: 401,
    validate: validateErrorEnvelope("Unauthorized"),
  },
  {
    name: "import-auth-gate",
    method: "POST",
    path: "/import",
    expectedStatus: 401,
    validate: validateErrorEnvelope("Unauthorized"),
  },
];

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status) {
  return status >= 500 && status <= 599;
}

export function sanitizeRedirectLocation(location, baseUrl) {
  const trimmed = String(location ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.origin && parsed.origin !== "null") {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return parsed.pathname;
  } catch {
    return trimmed.replace(/[?#].*$/, "").replace(/^([a-zA-Z][a-zA-Z\d+\-.]*:\/\/)[^/@]*@/, "$1");
  }
}

function describeStatusFailure(status, expectedStatus, response, text, baseUrl) {
  if (status === 403 && text.includes("1010")) {
    return "Cloudflare edge blocked request with HTTP 403 (error code: 1010); check User-Agent header";
  }
  if (status >= 300 && status < 400) {
    const safeLocation = sanitizeRedirectLocation(response.headers.get("location"), baseUrl);
    const target = safeLocation ? ` -> ${safeLocation}` : "";
    return `Expected HTTP ${expectedStatus}, got redirect HTTP ${status}${target} (redirect following is disabled)`;
  }
  return `Expected HTTP ${expectedStatus}, got HTTP ${status}`;
}

async function fetchTextWithTimeout(fetchFn, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)),
    timeoutMs,
  );
  try {
    const response = await fetchFn(url, {
      ...init,
      redirect: "manual",
      signal: controller.signal,
    });
    const rawText = await response.text();
    return { response, rawText };
  } finally {
    clearTimeout(timer);
  }
}

async function executeCheck(check, options, deps) {
  const url = joinSmokeUrl(options.baseUrl, check.path);
  const headers = buildSmokeHeaders(options);
  const startedAt = deps.now();

  let lastStatus = null;
  let lastError = "Unknown error";

  for (let attempt = 1; attempt <= options.attempts; attempt++) {
    try {
      const { response, rawText } = await fetchTextWithTimeout(
        deps.fetchFn,
        url,
        { method: check.method, headers },
        options.timeoutMs,
      );
      lastStatus = response.status;

      if (response.status !== check.expectedStatus) {
        lastError = describeStatusFailure(
          response.status,
          check.expectedStatus,
          response,
          rawText,
          options.baseUrl,
        );
        if (isRetryableStatus(response.status) && attempt < options.attempts) {
          await deps.sleepFn(options.delayMs * 2 ** (attempt - 1));
          continue;
        }
        return {
          name: check.name,
          method: check.method,
          path: check.path,
          ok: false,
          status: lastStatus,
          attempts: attempt,
          durationMs: deps.now() - startedAt,
          error: lastError,
        };
      }

      const contentTypeError = validateJsonContentType(response);
      if (contentTypeError) {
        return {
          name: check.name,
          method: check.method,
          path: check.path,
          ok: false,
          status: lastStatus,
          attempts: attempt,
          durationMs: deps.now() - startedAt,
          error: contentTypeError,
        };
      }

      let parsedBody;
      try {
        parsedBody = JSON.parse(rawText);
      } catch {
        return {
          name: check.name,
          method: check.method,
          path: check.path,
          ok: false,
          status: lastStatus,
          attempts: attempt,
          durationMs: deps.now() - startedAt,
          error: "Response body is not valid JSON",
        };
      }

      const validationError = check.validate(response, parsedBody);
      if (validationError) {
        return {
          name: check.name,
          method: check.method,
          path: check.path,
          ok: false,
          status: lastStatus,
          attempts: attempt,
          durationMs: deps.now() - startedAt,
          error: validationError,
        };
      }

      return {
        name: check.name,
        method: check.method,
        path: check.path,
        ok: true,
        status: lastStatus,
        attempts: attempt,
        durationMs: deps.now() - startedAt,
      };
    } catch (error) {
      lastStatus = null;
      lastError = error instanceof Error ? error.message || error.name : "Network request failed";
      if (attempt < options.attempts) {
        await deps.sleepFn(options.delayMs * 2 ** (attempt - 1));
        continue;
      }
      return {
        name: check.name,
        method: check.method,
        path: check.path,
        ok: false,
        status: null,
        attempts: attempt,
        durationMs: deps.now() - startedAt,
        error: lastError,
      };
    }
  }

  return {
    name: check.name,
    method: check.method,
    path: check.path,
    ok: false,
    status: lastStatus,
    attempts: options.attempts,
    durationMs: deps.now() - startedAt,
    error: lastError,
  };
}

export async function runPostDeploySmoke(rawOptions, deps = {}) {
  const options = normalizeSmokeOptions(rawOptions);
  // Validate headers early before issuing any request.
  buildSmokeHeaders(options);

  const runtimeDeps = {
    fetchFn: deps.fetchFn ?? fetch,
    sleepFn: deps.sleepFn ?? defaultSleep,
    now: deps.now ?? Date.now,
    checks: deps.checks ?? SMOKE_CHECKS,
  };

  const results = [];
  for (const check of runtimeDeps.checks) {
    results.push(await executeCheck(check, options, runtimeDeps));
  }
  return {
    ok: results.every((entry) => entry.ok),
    baseUrl: options.baseUrl,
    checks: results,
  };
}

export function formatSmokeReport(report) {
  const lines = [`Post-deploy smoke target: ${report.baseUrl}`];
  for (const check of report.checks) {
    const badge = check.ok ? "PASS" : "FAIL";
    const status = check.status === null ? "ERR" : String(check.status);
    const detail = check.error ? ` — ${check.error}` : "";
    lines.push(
      `[${badge}] ${check.method} ${check.path} (HTTP ${status}, attempts=${check.attempts}, ${check.durationMs}ms)${detail}`,
    );
  }
  const passed = report.checks.filter((entry) => entry.ok).length;
  lines.push(`Summary: ${passed}/${report.checks.length} checks passed.`);
  return lines.join("\n");
}

async function main() {
  try {
    const options = parseSmokeOptions(process.argv.slice(2), process.env);
    const report = await runPostDeploySmoke(options);
    console.log(formatSmokeReport(report));
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
