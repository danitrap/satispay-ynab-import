import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Effect } from "effect";
import { AppConfig } from "../src/application/app-config.ts";
import { PreparedImportError, prepareImportFromFile } from "../src/application/prepare-import.ts";
import { PreparedImportInputError } from "../src/application/prepared-import-input.ts";
import {
  SatispayExportHeaderError,
  SatispayExportReader,
} from "../src/application/satispay-export-reader.ts";
import { WorkbookError } from "../src/application/workbook-reader.ts";
import { calendarDate } from "../src/domain/primitives.ts";
import { classifyMovements } from "../src/domain/movement-classification.ts";
import { prepareImport } from "../src/domain/prepared-import.ts";
import { parseSatispayExport } from "../src/infrastructure/satispay-export-reader.ts";
import { buildPreparedImport } from "../src/infrastructure/build-prepared-import.ts";
import { previewSatispay } from "../src/infrastructure/preview-rows.ts";

const headers = [
  "Data",
  "Nome",
  "Descrizione",
  "Importo",
  "Tipo",
  "Stato",
  "Disponibilità",
  "Buoni Pasto",
  "ID",
];
const at = (day) => new Date(`2026-08-${String(day).padStart(2, "0")}T12:00:00.000Z`);
const row = (day, name, nominal, type, wallet, benefit, id) => [
  at(day),
  name,
  id,
  nominal,
  type,
  "✅ Approvato",
  wallet,
  benefit,
  id,
];
const rows = [
  headers,
  row(28, "Cafe", 20.23, "🔄 Rimborso", 20.23, null, "refund"),
  row(20, "Cafe", -20.23, "🏬 a un Negozio", -4.23, -16, "purchase"),
  row(10, "Shop", -5, "🏬 a un Negozio", -5, null, "before-cutoff"),
];

test("the same export yields the same classification apart from the import cutoff", () => {
  const parsed = parseSatispayExport(rows);
  assert.equal(parsed._tag, "Export");
  const cutoff = calendarDate("2026-08-15");
  assert.ok(cutoff);
  const previewClassification = classifyMovements(parsed.satispayExport);
  const prepared = prepareImport(parsed.satispayExport, cutoff);
  const built = buildPreparedImport(rows, "2026-08-15");
  const preview = previewSatispay(rows);

  assert.equal(prepared.importCutoff, cutoff);
  assert.deepEqual(built.preparedImport, prepared);
  assert.equal(preview.refundsAdjusted, previewClassification.refundsAdjusted);
  assert.deepEqual(preview.balanceCheck, previewClassification.balanceCheck);
  assert.equal(prepared.refundsAdjusted, previewClassification.refundsAdjusted);
  assert.equal(prepared.refundsUnresolved, previewClassification.refundsUnresolved);
  assert.deepEqual(prepared.balanceCheck, previewClassification.balanceCheck);

  let cutoffSkips = 0;
  for (const [index, withoutCutoff] of previewClassification.movements.entries()) {
    const withCutoff = prepared.movements[index];
    const early =
      withoutCutoff.movement.date._tag === "Valid" &&
      withoutCutoff.movement.date.calendarDate < cutoff;
    if (early) {
      cutoffSkips++;
      assert.equal(withCutoff._tag, "SkippedMovement");
      assert.equal(withCutoff.reason, "outside_import_period");
      assert.notEqual(withoutCutoff._tag, "SkippedMovement");
    } else {
      assert.deepEqual(withCutoff, withoutCutoff);
    }
  }
  assert.equal(cutoffSkips, 1);
  assert.equal(built.counts.olderThanStart, cutoffSkips);
  assert.equal(preview.eligible, 3);
  assert.equal(built.summary.eligible, 2);
  const refund = built.candidates.find((candidate) => candidate.satispayId === "refund");
  const classifiedRefund = prepared.movements.find(
    (item) =>
      item.movement.satispayMovementIdentifier._tag === "Unique" &&
      item.movement.satispayMovementIdentifier.value === "refund",
  );
  assert.equal(classifiedRefund._tag, "ImportCandidate");
  assert.equal(refund.amountMilliunits, classifiedRefund.amountMilliunits);
  assert.equal(refund.amountMilliunits, 4230);
});

test("PreparedImportError messages and prepareImportFromFile error mapping stay exact", async () => {
  const expectedMessages = {
    InvalidCutoff: "Invalid YNAB_IMPORT_FROM: expected YYYY-MM-DD",
    EmptyWorkbook: "Empty Satispay spreadsheet",
    MissingColumns: "Missing Satispay export columns",
    MissingIdColumn: "Missing Satispay transaction ID column",
    AmountOverflow: "Wallet totals exceed the safe integer range",
  };
  for (const [reason, message] of Object.entries(expectedMessages)) {
    assert.equal(new PreparedImportError({ reason }).message, message);
  }

  const fakeConfig = {
    importFrom: Effect.succeed(calendarDate("2026-08-15")),
    writesEnabled: Effect.succeed(false),
    target: Effect.die("unused"),
  };

  for (const [headerReason, expectedReason] of [
    ["EmptyExport", "EmptyWorkbook"],
    ["MissingColumns", "MissingColumns"],
    ["MissingMovementIdentifier", "MissingIdColumn"],
  ]) {
    const failure = await Effect.runPromise(
      prepareImportFromFile(new ArrayBuffer(0)).pipe(
        Effect.provideService(AppConfig, fakeConfig),
        Effect.provideService(SatispayExportReader, {
          read: () => Effect.fail(new SatispayExportHeaderError({ reason: headerReason })),
        }),
        Effect.flip,
      ),
    );
    assert.equal(failure._tag, "PreparedImportError");
    assert.equal(failure.reason, expectedReason);
    assert.equal(failure.message, expectedMessages[expectedReason]);
  }

  const workbookErr = new WorkbookError("Cannot parse XLSX workbook.");
  const passthrough = await Effect.runPromise(
    prepareImportFromFile(new ArrayBuffer(0)).pipe(
      Effect.provideService(AppConfig, fakeConfig),
      Effect.provideService(SatispayExportReader, {
        read: () => Effect.fail(workbookErr),
      }),
      Effect.flip,
    ),
  );
  assert.equal(passthrough, workbookErr);

  const overflowExport = {
    includesWalletBalance: false,
    movements: [
      {
        satispayMovementIdentifier: { _tag: "Unique", value: "big-1" },
        date: { _tag: "Valid", calendarDate: "2026-08-20", instantMs: Date.parse("2026-08-20") },
        nominalAmount: { _tag: "Amount", cents: 5e14 },
        reportedWalletAmount: { _tag: "Amount", cents: 5e14 },
        mealVoucherAmount: { _tag: "Absent" },
        flexBenefitAmount: { _tag: "Absent" },
        walletBalance: { _tag: "Absent" },
        satispayApproval: "approved",
        kind: "other",
        typeLabel: "Altro",
        name: "Big",
        description: "",
      },
      {
        satispayMovementIdentifier: { _tag: "Unique", value: "big-2" },
        date: { _tag: "Valid", calendarDate: "2026-08-21", instantMs: Date.parse("2026-08-21") },
        nominalAmount: { _tag: "Amount", cents: 5e14 },
        reportedWalletAmount: { _tag: "Amount", cents: 5e14 },
        mealVoucherAmount: { _tag: "Absent" },
        flexBenefitAmount: { _tag: "Absent" },
        walletBalance: { _tag: "Absent" },
        satispayApproval: "approved",
        kind: "other",
        typeLabel: "Altro",
        name: "Big",
        description: "",
      },
    ],
  };
  const overflowFailure = await Effect.runPromise(
    prepareImportFromFile(new ArrayBuffer(0)).pipe(
      Effect.provideService(AppConfig, fakeConfig),
      Effect.provideService(SatispayExportReader, {
        read: () => Effect.succeed(overflowExport),
      }),
      Effect.flip,
    ),
  );
  assert.equal(overflowFailure._tag, "PreparedImportError");
  assert.equal(overflowFailure.reason, "AmountOverflow");
});

test("buildPreparedImport validates cutoff/headers, formats payees/memos, and sorts candidates by date then id", () => {
  assert.throws(
    () => buildPreparedImport(rows, "not-a-date"),
    (error) => error instanceof PreparedImportInputError && error.reason === "InvalidCutoff",
  );
  assert.throws(
    () => buildPreparedImport([], "2026-08-15"),
    (error) => error instanceof PreparedImportInputError && error.reason === "EmptyWorkbook",
  );
  assert.throws(
    () => buildPreparedImport([["Data", "ID"]], "2026-08-15"),
    (error) => error instanceof PreparedImportInputError && error.reason === "MissingColumns",
  );
  assert.throws(
    () =>
      buildPreparedImport(
        [headers.slice(0, -1), row(20, "Shop", -5, "Altro", -5, null, "x").slice(0, -1)],
        "2026-08-15",
      ),
    (error) => error instanceof PreparedImportInputError && error.reason === "MissingIdColumn",
  );

  const built = buildPreparedImport(
    [
      headers,
      // Out-of-order dates and equal dates with out-of-order IDs, plus cashback & fallback payees & clipping
      [at(22), "B".repeat(95), "m".repeat(240), -5, "Altro", "✅ Approvato", -5, null, "id-b"],
      [at(22), "-", "", -2, "", "✅ Approvato", -2, null, "id-a"],
      [at(20), "-", "fallback type", -3, "Bonifico", "✅ Approvato", -3, null, "id-c"],
      [at(21), "Ignored", "points", 4, "🎖️ Punti", "✅ Approvato", 4, null, "id-cashback-pos"],
      [
        at(21),
        "Reversal",
        "points rev",
        -4,
        "🎖️ Punti",
        "✅ Approvato",
        -4,
        null,
        "id-cashback-neg",
      ],
      // Rejected row must be excluded from candidates
      [at(21), "Bad", "bad", -1, "Altro", "❌ Rifiutato", -1, null, "id-rejected"],
    ],
    "2026-08-15",
  );

  assert.deepEqual(
    built.candidates.map((c) => `${c.date}:${c.satispayId}`),
    [
      "2026-08-20:id-c",
      "2026-08-21:id-cashback-neg",
      "2026-08-21:id-cashback-pos",
      "2026-08-22:id-a",
      "2026-08-22:id-b",
    ],
  );
  const byId = Object.fromEntries(built.candidates.map((c) => [c.satispayId, c]));
  assert.equal(byId["id-c"].payee, "Satispay — Bonifico");
  assert.equal(byId["id-a"].payee, "Satispay");
  assert.equal(byId["id-a"].memo, "");
  assert.equal(byId["id-b"].payee, "B".repeat(80));
  assert.equal(byId["id-b"].memo, "m".repeat(200));
  assert.equal(byId["id-cashback-pos"].payee, "Satispay Cashback");
  assert.equal(byId["id-cashback-neg"].payee, "Reversal");
  assert.equal(built.counts.rejected, 1);
});
