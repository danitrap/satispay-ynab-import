import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { readSheet } from "read-excel-file/universal";
import { Effect } from "effect";
import { YnabPlanCatalog } from "../src/application/list-ynab-accounts.ts";
import { SatispayExportReader } from "../src/application/satispay-export-reader.ts";
import { YnabGateway } from "../src/application/ynab-gateway.ts";
import { handleRequestEffect } from "../src/http/handle-request.ts";
import { requestLiveLayer } from "../src/main.ts";
import {
  CONTRACT_CUTOFF,
  CONTRACT_HEADERS,
  CONTRACT_MOVEMENTS,
  createContractSatispayWorkbook,
} from "../scripts/generate-contract-fixtures.mjs";

const goldenWorkbook = readFileSync(
  new URL("./fixtures/contracts/satispay-export-golden.xlsx", import.meta.url),
);
const goldenExpected = JSON.parse(
  readFileSync(
    new URL("./fixtures/contracts/satispay-export-golden.expected.json", import.meta.url),
    "utf8",
  ),
);
const ynabGolden = JSON.parse(
  readFileSync(new URL("./fixtures/contracts/ynab-api-golden.json", import.meta.url), "utf8"),
);

const YNAB_API_ORIGIN = "https://api.ynab.com";
const YNAB_TOKEN = "synthetic-ynab-secret";

const ALLOWED_YNAB_TX_KEYS = new Set([
  "account_id",
  "date",
  "amount",
  "payee_name",
  "memo",
  "cleared",
  "approved",
  "flag_color",
  "import_id",
]);

function arrayBuffer(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}

/** Verifies outbound YNAB API v1 request origin, path prefix, auth, Accept, and Content-Type headers. */
function assertYnabOutboundRequest(url, init, expectedMethod, expectedPath) {
  const parsed = new URL(url);
  assert.equal(parsed.origin, YNAB_API_ORIGIN, `Unexpected YNAB origin: ${parsed.origin}`);
  assert.equal(parsed.pathname, `/v1${expectedPath}`, `Unexpected YNAB path: ${parsed.pathname}`);
  assert.equal(init.method, expectedMethod);
  const headers = new Headers(init.headers);
  assert.equal(headers.get("authorization"), `Bearer ${YNAB_TOKEN}`);
  assert.equal(headers.get("accept"), "application/json");
  if (expectedMethod === "POST") {
    assert.match(headers.get("content-type") ?? "", /^application\/json\b/i);
  }
}

/** Validates an outbound YNAB v1 POST /transactions payload against the external API contract. */
function assertYnabCreateTransactionsContract(payload) {
  assert.equal(typeof payload, "object");
  assert.notEqual(payload, null);
  assert.deepEqual(Object.keys(payload), ["transactions"]);
  assert.equal(Array.isArray(payload.transactions), true);
  assert.equal(payload.transactions.length > 0, true);

  for (const tx of payload.transactions) {
    for (const key of Object.keys(tx)) {
      assert.equal(ALLOWED_YNAB_TX_KEYS.has(key), true, `Unexpected YNAB wire field: ${key}`);
    }
    assert.equal(typeof tx.account_id, "string");
    assert.equal(tx.account_id.length > 0, true);
    assert.match(tx.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(Number.isSafeInteger(tx.amount), true);
    assert.notEqual(tx.amount, 0);
    assert.equal(typeof tx.payee_name, "string");
    assert.equal(tx.payee_name.length > 0 && tx.payee_name.length <= 100, true);
    assert.equal(tx.cleared === "cleared" || tx.cleared === "uncleared", true);
    assert.equal(tx.approved, false);
    assert.match(tx.import_id, /^SPS:[0-9a-f]{32}$/);
    assert.equal(tx.import_id.length, 36);
    if ("memo" in tx) {
      assert.equal(typeof tx.memo, "string");
      assert.equal(tx.memo.length > 0 && tx.memo.length <= 500, true);
    }
    if ("flag_color" in tx) {
      assert.equal(tx.flag_color, "orange");
      assert.equal(tx.cleared, "uncleared");
    }
  }
}

function makeEnv(overrides = {}) {
  return {
    UPLOAD_TOKEN: "synthetic-upload-secret",
    YNAB_IMPORT_FROM: CONTRACT_CUTOFF,
    YNAB_TOKEN,
    YNAB_PLAN_ID: ynabGolden.planId,
    YNAB_ACCOUNT_ID: ynabGolden.accountId,
    YNAB_WRITE_ENABLED: "true",
    ...overrides,
  };
}

function callWorker(path, body, fetchFn, envOverrides = {}) {
  const request = new Request(`https://local.invalid${path}`, {
    method: path === "/ynab/accounts" ? "GET" : "POST",
    headers: {
      Authorization: "Bearer synthetic-upload-secret",
      ...(path === "/import" ? { "X-Confirm-Import": "yes" } : {}),
      ...(body ? { "Content-Type": "application/octet-stream" } : {}),
    },
    ...(body ? { body } : {}),
  });
  return Effect.runPromise(
    handleRequestEffect(request).pipe(
      Effect.provide(requestLiveLayer(makeEnv(envOverrides), fetchFn)),
    ),
  );
}

test("golden Satispay XLSX fixture matches deterministic generator and parses cleanly", async () => {
  const generated = await readSheet(arrayBuffer(createContractSatispayWorkbook()));
  const committed = await readSheet(arrayBuffer(goldenWorkbook));
  assert.deepEqual(committed, generated);
  assert.equal(committed.length, CONTRACT_MOVEMENTS.length + 1);
  assert.deepEqual(committed[0], CONTRACT_HEADERS);

  const exported = await Effect.runPromise(
    Effect.gen(function* () {
      const reader = yield* SatispayExportReader;
      return yield* reader.read(arrayBuffer(goldenWorkbook));
    }).pipe(Effect.provide(requestLiveLayer({}))),
  );
  assert.equal(exported.includesWalletBalance, true);
  assert.equal(exported.movements.length, 14);
});

test("golden Satispay export matches expected preview, prepare, and YNAB wire payload contracts", async () => {
  const previewRes = await callWorker("/preview", goldenWorkbook, async () => {
    throw new Error("Preview must not call YNAB");
  });
  assert.equal(previewRes.status, 200);
  assert.deepEqual(await previewRes.json(), goldenExpected.preview);

  const prepareRes = await callWorker("/prepare", goldenWorkbook, async () => {
    throw new Error("Prepare must not call YNAB");
  });
  assert.equal(prepareRes.status, 200);
  assert.deepEqual(await prepareRes.json(), goldenExpected.prepare);

  const capturedPosts = [];
  const importRes = await callWorker("/import", goldenWorkbook, async (url, init) => {
    const pathname = new URL(url).pathname;
    if (
      init.method === "GET" &&
      pathname === `/v1/plans/${ynabGolden.planId}/accounts/${ynabGolden.accountId}`
    ) {
      assertYnabOutboundRequest(
        url,
        init,
        "GET",
        `/plans/${ynabGolden.planId}/accounts/${ynabGolden.accountId}`,
      );
      return Response.json(ynabGolden.getAccountResponse);
    }
    if (init.method === "POST" && pathname === `/v1/plans/${ynabGolden.planId}/transactions`) {
      assertYnabOutboundRequest(url, init, "POST", `/plans/${ynabGolden.planId}/transactions`);
      const payload = JSON.parse(init.body);
      capturedPosts.push({ headers: new Headers(init.headers), payload });
      assertYnabCreateTransactionsContract(payload);
      return Response.json(
        {
          data: {
            transaction_ids: payload.transactions.map((_, index) => `ynab-tx-${index + 1}`),
            duplicate_import_ids: [],
            server_knowledge: 9001,
          },
        },
        { status: 201 },
      );
    }
    throw new Error(`Unexpected YNAB request: ${init.method} ${url}`);
  });

  assert.equal(importRes.status, 200);
  const importBody = await importRes.json();
  assert.equal(importBody.mode, "import-completed");
  assert.equal(importBody.processed, 8);
  assert.equal(importBody.duplicateImports, 0);
  assert.equal(importBody.provisional, 1);
  assert.equal(importBody.refundsAdjusted, 1);
  assert.equal(importBody.refundsUnresolved, 1);
  assert.equal(capturedPosts.length, 1);
  assert.deepEqual(capturedPosts[0].payload, goldenExpected.ynabCreateTransactionsPayload);

  // Ensure private transaction fields do not leak in Worker HTTP responses.
  const serialized = JSON.stringify(importBody);
  for (const sensitive of [
    "Bistrot Contrattuale",
    "Libreria Contrattuale",
    "Forno Contrattuale",
    "ctr-refund-approved-matched",
    "SPS:6b1f39a84b09973fe666c9f550ef312d",
  ]) {
    assert.equal(serialized.includes(sensitive), false, `Leaked ${sensitive}`);
  }
});

test("GET /ynab/accounts discovers active Satispay accounts from golden YNAB API responses with strict outbound headers", async () => {
  const secondPlanId = ynabGolden.getPlansResponse.data.plans[1].id;
  const calledPaths = [];
  const response = await callWorker("/ynab/accounts", null, async (url, init) => {
    const pathname = new URL(url).pathname;
    calledPaths.push(pathname);
    if (pathname === "/v1/plans") {
      assertYnabOutboundRequest(url, init, "GET", "/plans");
      return Response.json(ynabGolden.getPlansResponse);
    }
    if (pathname === `/v1/plans/${ynabGolden.planId}/accounts`) {
      assertYnabOutboundRequest(url, init, "GET", `/plans/${ynabGolden.planId}/accounts`);
      return Response.json(ynabGolden.getAccountsResponse);
    }
    if (pathname === `/v1/plans/${secondPlanId}/accounts`) {
      assertYnabOutboundRequest(url, init, "GET", `/plans/${secondPlanId}/accounts`);
      return Response.json({ data: { accounts: [] } });
    }
    throw new Error(`Unexpected YNAB request: ${init.method} ${url}`);
  });

  assert.equal(response.status, 200);
  assert.deepEqual(calledPaths, [
    "/v1/plans",
    `/v1/plans/${ynabGolden.planId}/accounts`,
    `/v1/plans/${secondPlanId}/accounts`,
  ]);
  assert.deepEqual(await response.json(), {
    ok: true,
    truncated: false,
    matches: [
      {
        planId: ynabGolden.planId,
        planName: "Synthetic Household Plan",
        accountId: ynabGolden.accountId,
        accountName: "Satispay Cash Wallet",
        onBudget: true,
      },
      {
        planId: ynabGolden.planId,
        planName: "Synthetic Household Plan",
        accountId: "00000000-0000-4000-8000-000000000204",
        accountName: "Satispay Tracking",
        onBudget: false,
      },
    ],
  });
});

test("golden YNAB API v1 read and batch import responses decode with extra fields preserved safely", async () => {
  const seenRequests = [];
  const fetchFn = async (url, init) => {
    const parsedUrl = new URL(url);
    seenRequests.push({
      method: init.method,
      pathname: parsedUrl.pathname,
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (init.method === "GET" && parsedUrl.pathname === "/v1/plans") {
      assertYnabOutboundRequest(url, init, "GET", "/plans");
      return Response.json(ynabGolden.getPlansResponse);
    }
    if (init.method === "GET" && parsedUrl.pathname === `/v1/plans/${ynabGolden.planId}/accounts`) {
      assertYnabOutboundRequest(url, init, "GET", `/plans/${ynabGolden.planId}/accounts`);
      return Response.json(ynabGolden.getAccountsResponse);
    }
    if (
      init.method === "GET" &&
      parsedUrl.pathname === `/v1/plans/${ynabGolden.planId}/accounts/${ynabGolden.accountId}`
    ) {
      assertYnabOutboundRequest(
        url,
        init,
        "GET",
        `/plans/${ynabGolden.planId}/accounts/${ynabGolden.accountId}`,
      );
      return Response.json(ynabGolden.getAccountResponse);
    }
    if (
      init.method === "POST" &&
      parsedUrl.pathname === `/v1/plans/${ynabGolden.planId}/transactions`
    ) {
      assertYnabOutboundRequest(url, init, "POST", `/plans/${ynabGolden.planId}/transactions`);
      assertYnabCreateTransactionsContract(JSON.parse(init.body));
      const callIndex = seenRequests.filter((entry) => entry.method === "POST").length;
      return Response.json(
        callIndex === 1
          ? ynabGolden.createTransactionsResponse
          : ynabGolden.createTransactionsPartialDuplicateResponse,
        { status: 201 },
      );
    }
    throw new Error(`Unexpected URL: ${init.method} ${url}`);
  };

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const catalog = yield* YnabPlanCatalog;
      const gateway = yield* YnabGateway;
      const plans = yield* catalog.listPlans();
      const accounts = yield* gateway.listAccounts(ynabGolden.planId);
      const account = yield* gateway.readAccount(ynabGolden.planId, ynabGolden.accountId);
      const batchInput = ynabGolden.createTransactionsRequest.transactions.map((tx) => ({
        accountId: tx.account_id,
        date: tx.date,
        amountMilliunits: tx.amount,
        payee: tx.payee_name,
        ...(tx.memo ? { memo: tx.memo } : {}),
        cleared: tx.cleared,
        approved: tx.approved,
        ...(tx.flag_color ? { flagColor: tx.flag_color } : {}),
        importId: tx.import_id,
      }));
      const createdFresh = yield* gateway.createImportBatch({
        planId: ynabGolden.planId,
        transactions: batchInput,
      });
      const createdWithDup = yield* gateway.createImportBatch({
        planId: ynabGolden.planId,
        transactions: batchInput,
      });
      return { plans, accounts, account, createdFresh, createdWithDup };
    }).pipe(Effect.provide(requestLiveLayer(makeEnv(), fetchFn))),
  );

  assert.deepEqual(result.plans, [
    { id: ynabGolden.planId, name: "Synthetic Household Plan" },
    { id: "00000000-0000-4000-8000-000000000102", name: "Synthetic Travel Plan" },
  ]);
  assert.equal(result.accounts.length, 4);
  assert.equal(result.accounts[3].deleted, false);
  assert.deepEqual(result.account, {
    id: ynabGolden.accountId,
    name: "Satispay Cash Wallet",
    onBudget: true,
    closed: false,
    deleted: false,
  });
  assert.deepEqual(result.createdFresh, {
    transactionIds: ynabGolden.createTransactionsResponse.data.transaction_ids,
    duplicateImportIds: [],
  });
  assert.deepEqual(result.createdWithDup, {
    transactionIds: ynabGolden.createTransactionsPartialDuplicateResponse.data.transaction_ids,
    duplicateImportIds:
      ynabGolden.createTransactionsPartialDuplicateResponse.data.duplicate_import_ids,
  });

  // Outbound serialized JSON matches golden request payload byte-for-key.
  const firstPost = seenRequests.find((entry) => entry.method === "POST");
  assert.deepEqual(firstPost.body, ynabGolden.createTransactionsRequest);
});

test("golden YNAB error envelopes (401 and 429) map cleanly without retrying or leaking upstream detail", async () => {
  const errorCases = [
    { status: 401, payload: ynabGolden.errorResponses.unauthorized },
    { status: 429, payload: ynabGolden.errorResponses.rateLimited },
  ];

  for (const scenario of errorCases) {
    let readCalls = 0;
    const readRes = await callWorker("/ynab/accounts", null, async (url, init) => {
      assertYnabOutboundRequest(url, init, "GET", "/plans");
      readCalls++;
      return Response.json(scenario.payload, { status: scenario.status });
    });
    assert.equal(readCalls, 1, `GET /plans must not retry HTTP ${scenario.status}`);
    assert.equal(readRes.status, 502);
    const readBody = await readRes.json();
    assert.equal(readBody.ok, false);
    assert.match(readBody.error, new RegExp(`HTTP ${scenario.status}`));
    assert.equal(JSON.stringify(readBody).includes(scenario.payload.error.detail), false);

    let postCalls = 0;
    const importRes = await callWorker("/import", goldenWorkbook, async (url, init) => {
      if (init.method === "GET") {
        assertYnabOutboundRequest(
          url,
          init,
          "GET",
          `/plans/${ynabGolden.planId}/accounts/${ynabGolden.accountId}`,
        );
        return Response.json(ynabGolden.getAccountResponse);
      }
      assertYnabOutboundRequest(url, init, "POST", `/plans/${ynabGolden.planId}/transactions`);
      postCalls++;
      return Response.json(scenario.payload, { status: scenario.status });
    });
    assert.equal(postCalls, 1, `POST /transactions must not retry HTTP ${scenario.status}`);
    assert.equal(importRes.status, 502);
    const importBody = await importRes.json();
    assert.equal(importBody.ok, false);
    assert.equal(importBody.mode, "import-failed");
    assert.equal(importBody.failed, 8);
    assert.equal(importBody.uncertain, 0);
    assert.match(importBody.error, new RegExp(`HTTP ${scenario.status}`));
    assert.equal(JSON.stringify(importBody).includes(scenario.payload.error.detail), false);
  }
});

test("Satispay export contract drift is detected on renamed headers or changed status/type labels", async () => {
  // 1. Renamed required column header (`Disponibilità` -> `Saldo`) fails with HTTP 422.
  const renamedColumnWorkbook = createContractSatispayWorkbook({
    headers: CONTRACT_HEADERS.map((name) => (name === "Disponibilità" ? "Saldo" : name)),
  });
  const headerError = await Effect.runPromise(
    Effect.gen(function* () {
      const reader = yield* SatispayExportReader;
      return yield* reader.read(arrayBuffer(renamedColumnWorkbook));
    }).pipe(Effect.provide(requestLiveLayer({})), Effect.flip),
  );
  assert.equal(headerError._tag, "SatispayExportHeaderError");
  assert.equal(headerError.reason, "MissingColumns");

  const renamedRes = await callWorker("/prepare", renamedColumnWorkbook, async () => {
    throw new Error("Should fail before YNAB");
  });
  assert.equal(renamedRes.status, 422);

  // 2. Renamed identifier column fails with MissingMovementIdentifier.
  const missingIdWorkbook = createContractSatispayWorkbook({
    headers: CONTRACT_HEADERS.map((name) => (name.startsWith("ID (") ? "Codice" : name)),
  });
  const idError = await Effect.runPromise(
    Effect.gen(function* () {
      const reader = yield* SatispayExportReader;
      return yield* reader.read(arrayBuffer(missingIdWorkbook));
    }).pipe(Effect.provide(requestLiveLayer({})), Effect.flip),
  );
  assert.equal(idError._tag, "SatispayExportHeaderError");
  assert.equal(idError.reason, "MissingMovementIdentifier");

  // 3. Drifted approval label (`✅ Approvato` -> `Approvato`) is rejected rather than silently imported.
  const driftedApprovalWorkbook = createContractSatispayWorkbook({
    movements: CONTRACT_MOVEMENTS.map((movement) =>
      movement.status === "✅ Approvato" ? { ...movement, status: "Approvato" } : movement,
    ),
  });
  const driftedApprovalRes = await callWorker("/prepare", driftedApprovalWorkbook, async () => {
    throw new Error("Should not call YNAB");
  });
  assert.equal(driftedApprovalRes.status, 200);
  const driftedApprovalBody = await driftedApprovalRes.json();
  assert.equal(driftedApprovalBody.eligible, 0);
  assert.equal(driftedApprovalBody.olderThanStart, 2);
  assert.equal(driftedApprovalBody.withoutAvailability, 2);
  assert.equal(driftedApprovalBody.issues.not_approved, 10);

  // 4. Drifted refund type label (`🔄 Rimborso` -> `Rimborso`) breaks refund adjustment vs golden contract.
  const driftedRefundWorkbook = createContractSatispayWorkbook({
    movements: CONTRACT_MOVEMENTS.map((movement) =>
      movement.type === "🔄 Rimborso" ? { ...movement, type: "Rimborso" } : movement,
    ),
  });
  const driftedRefundBody = await (
    await callWorker("/prepare", driftedRefundWorkbook, async () => {
      throw new Error("Should not call YNAB");
    })
  ).json();
  assert.equal(driftedRefundBody.refundsAdjusted, 0);
  assert.notEqual(driftedRefundBody.inflowMilliunits, goldenExpected.prepare.inflowMilliunits);
});

test("YNAB API v1 contract drift is detected on envelope, account schema, and batch response drift", async () => {
  // 1. Missing `data` envelope -> Response failure.
  const envelopeErr = await Effect.runPromise(
    Effect.gen(function* () {
      const gateway = yield* YnabGateway;
      return yield* gateway.readAccount(ynabGolden.planId, ynabGolden.accountId);
    }).pipe(
      Effect.provide(
        requestLiveLayer(makeEnv(), async () =>
          Response.json({ account: ynabGolden.getAccountResponse.data.account }),
        ),
      ),
      Effect.flip,
    ),
  );
  assert.equal(envelopeErr._tag, "YnabGatewayError");
  assert.deepEqual(envelopeErr.reason, { _tag: "Response" });

  // 2. Account field type drift (`on_budget: "true"` string instead of boolean) -> Contract failure, no retry.
  let readAttempts = 0;
  const accountDriftErr = await Effect.runPromise(
    Effect.gen(function* () {
      const gateway = yield* YnabGateway;
      return yield* gateway.readAccount(ynabGolden.planId, ynabGolden.accountId);
    }).pipe(
      Effect.provide(
        requestLiveLayer(makeEnv(), async () => {
          readAttempts++;
          return Response.json({
            data: {
              account: {
                ...ynabGolden.getAccountResponse.data.account,
                on_budget: "true",
              },
            },
          });
        }),
      ),
      Effect.flip,
    ),
  );
  assert.equal(accountDriftErr._tag, "YnabGatewayError");
  assert.deepEqual(accountDriftErr.reason, { _tag: "Contract" });
  assert.equal(readAttempts, 1);

  // 3. Batch response schema drift (`transaction_ids` renamed to `ids`) -> HTTP 502 import-failed, single POST attempt.
  let postAttempts = 0;
  const driftedBatchRes = await callWorker("/import", goldenWorkbook, async (_url, init) => {
    if (init.method === "GET") return Response.json(ynabGolden.getAccountResponse);
    postAttempts++;
    return Response.json({
      data: {
        ids: ["tx-1"],
        duplicate_import_ids: [],
      },
    });
  });
  assert.equal(driftedBatchRes.status, 502);
  assert.equal(postAttempts, 1);
  const driftedBatchBody = await driftedBatchRes.json();
  assert.equal(driftedBatchBody.ok, false);
  assert.equal(driftedBatchBody.mode, "import-failed");
  assert.equal(driftedBatchBody.uncertain, 8);

  // 4. Outbound YNAB contract validator rejects drifted wire payloads (non-integer amount, bad import_id, extra key).
  assert.throws(
    () =>
      assertYnabCreateTransactionsContract({
        transactions: [{ ...ynabGolden.createTransactionsRequest.transactions[0], amount: -34.5 }],
      }),
    /AssertionError/,
  );
  assert.throws(
    () =>
      assertYnabCreateTransactionsContract({
        transactions: [
          { ...ynabGolden.createTransactionsRequest.transactions[0], import_id: "BAD:123" },
        ],
      }),
    /AssertionError/,
  );
  assert.throws(
    () =>
      assertYnabCreateTransactionsContract({
        transactions: [
          { ...ynabGolden.createTransactionsRequest.transactions[0], unexpected_field: true },
        ],
      }),
    /Unexpected YNAB wire field/,
  );
});
