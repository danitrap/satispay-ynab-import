import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Arbitrary, Effect, Layer, Schema } from "effect";
import {
  calendarDate,
  centsToMilliunits,
  makeCents,
  negateCents,
  parseCents,
  parseLocalizedNumber,
  satispayTransactionId,
} from "../src/domain/primitives.ts";
import { classifyMovements } from "../src/domain/movement-classification.ts";
import { prepareImport } from "../src/domain/prepared-import.ts";
import { previewSummary } from "../src/application/preview.ts";
import { importIdentity, toYnabTransaction } from "../src/application/ynab-transaction.ts";
import { importPrepared, reportedImportCounts } from "../src/application/import-prepared.ts";
import { YnabGateway, YnabGatewayError } from "../src/application/ynab-gateway.ts";
import { AppConfig } from "../src/application/app-config.ts";
import {
  CalendarDateSchema,
  YnabAccountIdSchema,
  YnabPlanIdSchema,
} from "../src/infrastructure/boundary-schema.ts";
import { appConfigLayer } from "../src/infrastructure/app-config.ts";
import { parseSatispayExport } from "../src/infrastructure/satispay-export-reader.ts";
import { buildPreparedImport } from "../src/infrastructure/build-prepared-import.ts";

const SEED_OVERRIDE = process.env.PBT_SEED ? Number(process.env.PBT_SEED) : undefined;

const checkProperty = async (arb, predicate, options = {}) => {
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(arb, predicate, {
      runs: 80,
      maxShrinks: 200,
      ...options,
      seed: SEED_OVERRIDE ?? options.seed ?? 20261219,
    }),
  );
  if (result._tag !== "Passed") {
    assert.fail(Arbitrary.formatCheckFailure(result) ?? JSON.stringify(result));
  }
  return result;
};

const intBetween = (minimum, maximum) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

const boolArb = Arbitrary.schema(Schema.Boolean);

const asciiAlphaNum = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
const shortTokenArb = (minLength = 1, maxLength = 16) =>
  Arbitrary.array(intBetween(0, asciiAlphaNum.length - 1), { minLength, maxLength }).pipe(
    Arbitrary.map((indices) => indices.map((i) => asciiAlphaNum[i]).join("")),
  );

const isLeapYear = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysInMonth = (year, month) => {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
};
const formatDate = (year, month, day) =>
  `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

const validDateArb = Arbitrary.all({
  year: intBetween(1970, 2099),
  month: intBetween(1, 12),
}).pipe(
  Arbitrary.flatMap(({ year, month }) =>
    intBetween(1, daysInMonth(year, month)).pipe(
      Arbitrary.map((day) => formatDate(year, month, day)),
    ),
  ),
);

const formatItalianCents = (cents, { thousands = false, plusSign = false } = {}) => {
  const sign = cents < 0 ? "-" : plusSign && cents > 0 ? "+" : "";
  const abs = Math.abs(cents);
  const whole = String(Math.floor(abs / 100));
  const grouped = thousands ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, ".") : whole;
  const frac = String(abs % 100).padStart(2, "0");
  return `${sign}${grouped},${frac}`;
};

const formatDotCents = (cents) => {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
};

const amountObj = (cents) => ({ _tag: "Amount", cents: makeCents(cents) });
const absentObj = { _tag: "Absent" };

const makeDateObj = (dateStr, offsetMs = 12 * 3600 * 1000) => ({
  _tag: "Valid",
  calendarDate: calendarDate(dateStr),
  instantMs: Date.parse(`${dateStr}T00:00:00.000Z`) + offsetMs,
});

const REFUND_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const BASE_HEADERS = [
  "Data",
  "Nome",
  "Descrizione",
  "Importo",
  "Tipo",
  "Stato",
  "Disponibilità",
  "Buoni Pasto",
  "FlexBen",
  "Disponibilità dopo la transazione",
  "ID",
];

// ============================================================================
// Group A: Parsing, Money Primitives, Milliunits & Boundary Schemas
// ============================================================================

test("PBT: parseCents round-trips exact cents across Italian/accounting formats and rejects sub-cent fractions", async () => {
  const arb = Arbitrary.all({
    cents: intBetween(-50_000_000, 50_000_000),
    format: Arbitrary.schema(
      Schema.Literals([
        "number",
        "it_plain",
        "it_thousands",
        "it_euro_nbsp",
        "it_unicode_minus",
        "it_plus",
        "parenthesized",
        "dot",
      ]),
    ),
    subCentDigit: intBetween(1, 9),
    subWhole: intBetween(-99_999, 99_999),
    subTwoDec: intBetween(0, 99),
  });

  await checkProperty(
    arb,
    ({ cents, format, subCentDigit, subWhole, subTwoDec }) => {
      let input;
      switch (format) {
        case "number":
          input = cents / 100;
          break;
        case "it_plain":
          input = formatItalianCents(cents);
          break;
        case "it_thousands":
          input = formatItalianCents(cents, { thousands: true });
          break;
        case "it_euro_nbsp":
          input = `€\u00a0${formatItalianCents(cents, { thousands: true })} `;
          break;
        case "it_unicode_minus":
          input = formatItalianCents(cents).replace("-", "−");
          break;
        case "it_plus":
          input = formatItalianCents(cents, { plusSign: true });
          break;
        case "parenthesized":
          input =
            cents < 0
              ? `(${formatItalianCents(-cents, { thousands: true })})`
              : formatItalianCents(cents);
          break;
        case "dot":
          input = formatDotCents(cents);
          break;
      }
      const parsed = parseCents(input);
      if (parsed !== cents) return false;

      // Sub-cent precision (non-zero 3rd decimal digit) must always be rejected.
      const subText = `${subWhole},${String(subTwoDec).padStart(2, "0")}${subCentDigit}`;
      if (parseCents(subText) !== null) return false;
      if (parseLocalizedNumber(subText) === null) return false;
      return true;
    },
    { runs: 150, seed: 101 },
  );
});

test("PBT: centsToMilliunits and negateCents preserve scaling, sign, involution, and overflow safety", async () => {
  const MAX_SAFE_CENTS = Math.floor(Number.MAX_SAFE_INTEGER / 10);
  const safeCentsArb = intBetween(-100_000_000_000, 100_000_000_000);
  const overflowOffsetArb = intBetween(1, 10_000_000);

  await checkProperty(
    Arbitrary.all({ cents: safeCentsArb, overflowOffset: overflowOffsetArb, negative: boolArb }),
    ({ cents, overflowOffset, negative }) => {
      const branded = makeCents(cents);
      if (branded === null) return false;
      const milliunits = centsToMilliunits(branded);
      if (milliunits !== cents * 10) return false;
      if (Math.sign(milliunits) !== Math.sign(cents)) return false;
      if (milliunits % 10 !== 0) return false;

      const negated = negateCents(branded);
      if (negateCents(negated) !== branded) return false;
      if (cents !== 0 && centsToMilliunits(negated) !== -milliunits) return false;

      const overflowCents = makeCents((negative ? -1 : 1) * (MAX_SAFE_CENTS + overflowOffset));
      if (overflowCents !== null && centsToMilliunits(overflowCents) !== null) return false;
      return true;
    },
    { runs: 120, seed: 102 },
  );
});

test("PBT: calendarDate and CalendarDateSchema accept valid Gregorian dates and reject invalid ones", async () => {
  const invalidDateArb = Arbitrary.all({
    year: intBetween(1970, 2099),
    kind: Arbitrary.schema(
      Schema.Literals(["month_zero", "month_high", "day_zero", "day_overflow", "bad_format"]),
    ),
    month: intBetween(1, 12),
    extra: intBetween(1, 10),
  }).pipe(
    Arbitrary.map(({ year, kind, month, extra }) => {
      switch (kind) {
        case "month_zero":
          return formatDate(year, 0, 10);
        case "month_high":
          return formatDate(year, 12 + extra, 10);
        case "day_zero":
          return formatDate(year, month, 0);
        case "day_overflow":
          return formatDate(year, month, daysInMonth(year, month) + extra);
        case "bad_format":
          return `${year}/${String(month).padStart(2, "0")}/10`;
      }
    }),
  );

  await checkProperty(
    Arbitrary.all({ valid: validDateArb, invalid: invalidDateArb }),
    ({ valid, invalid }) => {
      if (calendarDate(valid) !== valid) return false;
      if (Schema.decodeUnknownSync(CalendarDateSchema)(valid) !== valid) return false;
      if (calendarDate(invalid) !== null) return false;
      try {
        Schema.decodeUnknownSync(CalendarDateSchema)(invalid);
        return false;
      } catch {
        return true;
      }
    },
    { runs: 120, seed: 103 },
  );
});

test("PBT: YnabAccountIdSchema and YnabPlanIdSchema Arbitraries produce trimmed non-empty ids and reject padded/blank strings", async () => {
  const padCharArb = Arbitrary.schema(Schema.Literals([" ", "\t", "\n"]));
  const arb = Arbitrary.all({
    accountId: Arbitrary.schema(YnabAccountIdSchema),
    planId: Arbitrary.schema(YnabPlanIdSchema),
    pad: padCharArb,
    padLeft: boolArb,
    blankLen: intBetween(0, 5),
  });

  await checkProperty(
    arb,
    ({ accountId, planId, pad, padLeft, blankLen }) => {
      if (accountId.length < 1 || accountId.trim() !== accountId) return false;
      if (planId.length < 1 || planId.trim() !== planId) return false;
      if (Schema.decodeUnknownSync(YnabAccountIdSchema)(accountId) !== accountId) return false;
      if (Schema.decodeUnknownSync(YnabPlanIdSchema)(planId) !== planId) return false;

      const padded = padLeft ? pad + accountId : accountId + pad;
      const blank = pad.repeat(blankLen);
      for (const bad of [padded, blank]) {
        for (const schema of [YnabAccountIdSchema, YnabPlanIdSchema]) {
          let failed = false;
          try {
            Schema.decodeUnknownSync(schema)(bad);
          } catch {
            failed = true;
          }
          if (!failed) return false;
        }
      }
      return true;
    },
    { runs: 100, seed: 104 },
  );
});

test("PBT: appConfigLayer never leaks rejected secrets in ConfigurationError diagnostics", async () => {
  const arb = Arbitrary.all({
    secretSuffix: shortTokenArb(4, 24),
    padLeft: boolArb,
    which: Arbitrary.schema(Schema.Literals(["token", "uploadToken"])),
  });

  await checkProperty(
    arb,
    ({ secretSuffix, padLeft, which }) =>
      Effect.gen(function* () {
        // Unique synthetic prefix prevents accidental substring collisions with static error text.
        const secretCore = `pbt_secret_${secretSuffix}`;
        const invalidSecret = padLeft ? ` ${secretCore}` : `${secretCore} `;
        const env =
          which === "token"
            ? { YNAB_TOKEN: invalidSecret, UPLOAD_TOKEN: "valid-upload" }
            : { YNAB_TOKEN: "valid-ynab", UPLOAD_TOKEN: invalidSecret };
        const error = yield* Effect.gen(function* () {
          const config = yield* AppConfig;
          return yield* which === "token" ? config.token : config.uploadToken;
        }).pipe(Effect.provide(appConfigLayer(env)), Effect.flip);
        if (error._tag !== "ConfigurationError") return false;
        if (error.message.includes(secretCore)) return false;
        if (JSON.stringify(error).includes(secretCore)) return false;
        return true;
      }),
    { runs: 60, seed: 105 },
  );
});

// ============================================================================
// Group B: Satispay Export Parsing & Normalization
// ============================================================================

test("PBT: parseSatispayExport is invariant under column permutations, ID header suffix, and blank rows", async () => {
  const rowSpecArb = Arbitrary.all({
    date: validDateArb,
    useDateObject: boolArb,
    name: Arbitrary.schema(Schema.Literals(["-", " - ", "Cafe Uno", "  Market Due  ", "Pizzeria"])),
    description: shortTokenArb(0, 20),
    nominalCents: intBetween(-50_000, 50_000),
    walletCents: intBetween(-50_000, 50_000),
    type: Arbitrary.schema(
      Schema.Literals(["🏬 a un Negozio", "🔄 Rimborso", "🎖️ Punti", "🏦 Dalla Banca"]),
    ),
    approved: boolArb,
    id: shortTokenArb(3, 12),
    includeBalance: boolArb,
    balanceCents: intBetween(0, 200_000),
  });

  const permSeedArb = intBetween(0, 10_000);
  const blankInsertArb = Arbitrary.array(intBetween(0, 6), { minLength: 0, maxLength: 4 });

  const shuffleWithSeed = (arr, seed) => {
    const out = [...arr];
    let state = seed || 1;
    for (let i = out.length - 1; i > 0; i--) {
      state = (state * 1664525 + 1013904223) >>> 0;
      const j = state % (i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };

  await checkProperty(
    Arbitrary.all({
      specs: Arbitrary.array(rowSpecArb, { minLength: 1, maxLength: 8 }),
      permSeed: permSeedArb,
      blankSlots: blankInsertArb,
      useLongIdHeader: boolArb,
    }),
    ({ specs, permSeed, blankSlots, useLongIdHeader }) => {
      const toRow = (s) => [
        s.useDateObject ? new Date(`${s.date}T00:00:00.000Z`) : s.date,
        s.name,
        s.description,
        s.nominalCents / 100,
        s.type,
        s.approved ? "✅ Approvato" : "❌ Annullato",
        s.walletCents / 100,
        null,
        null,
        s.includeBalance ? s.balanceCents / 100 : null,
        s.id,
      ];

      const canonicalRows = [BASE_HEADERS, ...specs.map(toRow)];
      const canonical = parseSatispayExport(canonicalRows);
      if (canonical._tag !== "Export") return false;

      const perm = shuffleWithSeed(
        BASE_HEADERS.map((_, i) => i),
        permSeed,
      );
      const permutedHeader = perm.map((i) => {
        const col = BASE_HEADERS[i];
        return col === "ID" && useLongIdHeader ? "ID (Comunicalo all'Assistenza Clienti)" : col;
      });
      const permutedBody = specs.map((s) => {
        const r = toRow(s);
        return perm.map((i) => r[i]);
      });

      const withBlanks = [permutedHeader];
      const blankSet = new Set(blankSlots);
      if (blankSet.has(0)) withBlanks.unshift([null, "", "   "]);
      for (let i = 0; i < permutedBody.length; i++) {
        withBlanks.push(permutedBody[i]);
        if (blankSet.has(i + 1)) withBlanks.push(["", null, "  ", undefined]);
      }

      const permuted = parseSatispayExport(withBlanks);
      if (permuted._tag !== "Export") return false;
      assert.deepEqual(permuted.satispayExport, canonical.satispayExport);
      return true;
    },
    { runs: 80, seed: 201 },
  );
});

test("PBT: parseSatispayExport classifies Unique/Duplicate/Missing/NotText IDs, normalizes '-' names, and aligns Date vs ISO dates", async () => {
  const idCellArb = Arbitrary.schema(
    Schema.Literals(["id_a", " id_a ", "id_b", "id_c", "", "   ", "numeric", "null"]),
  ).pipe(
    Arbitrary.map((tag) => {
      if (tag === "numeric") return 12345;
      if (tag === "null") return null;
      return tag;
    }),
  );

  const rowArb = Arbitrary.all({
    idCell: idCellArb,
    date: validDateArb,
    hour: intBetween(0, 23),
    minute: intBetween(0, 59),
    name: Arbitrary.schema(Schema.Literals(["-", " - ", "Bar Roma", "  Shop  "])),
  });

  await checkProperty(
    Arbitrary.array(rowArb, { minLength: 1, maxLength: 10 }),
    (items) => {
      const headers = [
        "Data",
        "Nome",
        "Descrizione",
        "Importo",
        "Tipo",
        "Stato",
        "Disponibilità",
        "ID",
      ];
      const rowsFromDate = [
        headers,
        ...items.map((item) => [
          new Date(
            `${item.date}T${String(item.hour).padStart(2, "0")}:${String(item.minute).padStart(2, "0")}:00.000Z`,
          ),
          item.name,
          "",
          -10,
          "🏬 a un Negozio",
          "✅ Approvato",
          -10,
          item.idCell,
        ]),
      ];
      const rowsFromString = [
        headers,
        ...items.map((item) => [
          item.date,
          item.name,
          "",
          -10,
          "🏬 a un Negozio",
          "✅ Approvato",
          -10,
          item.idCell,
        ]),
      ];

      const parsedDate = parseSatispayExport(rowsFromDate);
      const parsedStr = parseSatispayExport(rowsFromString);
      if (parsedDate._tag !== "Export" || parsedStr._tag !== "Export") return false;

      // Compute expected multiplicity of trimmed non-empty string IDs.
      const counts = new Map();
      for (const item of items) {
        if (typeof item.idCell === "string" && item.idCell.trim() !== "") {
          const k = item.idCell.trim();
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
      }

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const mDate = parsedDate.satispayExport.movements[i];
        const mStr = parsedStr.satispayExport.movements[i];

        // Date cell vs ISO string agree on calendarDate.
        if (mDate.date._tag !== "Valid" || mStr.date._tag !== "Valid") return false;
        if (mDate.date.calendarDate !== item.date || mStr.date.calendarDate !== item.date) {
          return false;
        }

        // Name normalization: "-" (with optional whitespace) -> "".
        const expectedName = item.name.trim() === "-" ? "" : item.name.trim();
        if (mDate.name !== expectedName) return false;

        // Identifier classification matches multiplicity.
        const id = mDate.satispayMovementIdentifier;
        if (
          item.idCell === null ||
          (typeof item.idCell === "string" && item.idCell.trim() === "")
        ) {
          if (id._tag !== "Missing") return false;
        } else if (typeof item.idCell !== "string") {
          if (id._tag !== "NotText") return false;
        } else {
          const trimmed = item.idCell.trim();
          const expectedTag = counts.get(trimmed) === 1 ? "Unique" : "Duplicate";
          if (id._tag !== expectedTag || id.value !== trimmed) return false;
        }
      }
      return true;
    },
    { runs: 80, seed: 202 },
  );
});

test("PBT: parseSatispayExport reports HeaderError on blank exports, missing required columns, or missing ID column", async () => {
  const requiredColumns = [
    "Data",
    "Nome",
    "Descrizione",
    "Importo",
    "Tipo",
    "Stato",
    "Disponibilità",
  ];
  const arb = Arbitrary.all({
    blankCount: intBetween(0, 4),
    dropIndex: intBetween(0, requiredColumns.length - 1),
  });

  await checkProperty(
    arb,
    ({ blankCount, dropIndex }) => {
      const blanks = Array.from({ length: blankCount }, () => ["", null, "   "]);
      const empty = parseSatispayExport(blanks);
      if (empty._tag !== "HeaderError" || empty.reason !== "EmptyExport") return false;

      const missingRequired = [...requiredColumns.filter((_, i) => i !== dropIndex), "ID"];
      const resReq = parseSatispayExport([missingRequired]);
      if (resReq._tag !== "HeaderError" || resReq.reason !== "MissingColumns") return false;

      const resId = parseSatispayExport([requiredColumns]);
      if (resId._tag !== "HeaderError" || resId.reason !== "MissingMovementIdentifier") {
        return false;
      }
      return true;
    },
    { runs: 40, seed: 203 },
  );
});

// ============================================================================
// Group C: Movement Classification, Refund Matching, Cutoffs & Balance Check
// ============================================================================

const movementArb = Arbitrary.all({
  idTag: Arbitrary.schema(
    Schema.Literals(["Unique", "Unique", "Unique", "Duplicate", "Missing", "NotText"]),
  ),
  idVal: shortTokenArb(4, 12),
  dateValid: Arbitrary.schema(Schema.Literals([true, true, true, true, false])),
  dateStr: validDateArb,
  walletTag: Arbitrary.schema(
    Schema.Literals(["Amount", "Amount", "Amount", "Absent", "Unreadable"]),
  ),
  walletCents: intBetween(-50_000, 50_000),
  nominalCents: intBetween(-50_000, 50_000),
  approved: Arbitrary.schema(Schema.Literals(["approved", "approved", "approved", "notApproved"])),
  kind: Arbitrary.schema(
    Schema.Literals(["merchantPurchase", "merchantRefund", "cashback", "other"]),
  ),
  name: Arbitrary.schema(Schema.Literals(["Cafe A", "Market B", "Shop C", ""])),
  description: shortTokenArb(0, 20),
}).pipe(
  Arbitrary.map((raw) => {
    const identifier =
      raw.idTag === "Unique"
        ? { _tag: "Unique", value: raw.idVal }
        : raw.idTag === "Duplicate"
          ? { _tag: "Duplicate", value: raw.idVal }
          : { _tag: raw.idTag };
    const date = raw.dateValid ? makeDateObj(raw.dateStr) : { _tag: "Invalid" };
    const reportedWalletAmount =
      raw.walletTag === "Amount" ? amountObj(raw.walletCents) : { _tag: raw.walletTag };
    return {
      satispayMovementIdentifier: identifier,
      date,
      nominalAmount: amountObj(raw.nominalCents),
      reportedWalletAmount,
      mealVoucherAmount: absentObj,
      flexBenefitAmount: absentObj,
      walletBalance: absentObj,
      satispayApproval: raw.approved,
      kind: raw.kind,
      typeLabel: raw.kind,
      name: raw.name,
      description: raw.description,
    };
  }),
);

test("PBT: classifyMovements conserves movement count, candidate invariants, totals, and previewSummary consistency", async () => {
  await checkProperty(
    Arbitrary.array(movementArb, { minLength: 0, maxLength: 18 }),
    (movements) => {
      const classification = classifyMovements({ movements, includesWalletBalance: false });
      if (classification.movements.length !== movements.length) return false;
      if (classification.totals._tag !== "Exact") return false;

      let expectedInflow = 0;
      let expectedOutflow = 0;
      let candidateCount = 0;
      let provisionalCount = 0;
      let skippedCount = 0;
      let rejectedCount = 0;

      for (let i = 0; i < movements.length; i++) {
        const item = classification.movements[i];
        if (item.movement !== movements[i]) return false;

        if (item._tag === "ImportCandidate" || item._tag === "ProvisionalTransaction") {
          const cents =
            item._tag === "ImportCandidate" ? item.walletAmount : item.provisionalWalletAmount;
          if (cents === 0) return false;
          if (item.amountMilliunits !== cents * 10) return false;
          if (item.movement.satispayApproval !== "approved") return false;
          if (item.movement.satispayMovementIdentifier._tag !== "Unique") return false;
          if (item.movement.date._tag !== "Valid") return false;
          if (item.amountMilliunits > 0) expectedInflow += item.amountMilliunits;
          else expectedOutflow += -item.amountMilliunits;
          candidateCount++;
          if (item._tag === "ProvisionalTransaction") provisionalCount++;
        } else if (item._tag === "SkippedMovement") {
          skippedCount++;
        } else if (item._tag === "RejectedMovement") {
          rejectedCount++;
        } else {
          return false;
        }
      }

      const { inflowMilliunits, outflowMilliunits, netMilliunits } = classification.totals;
      if (inflowMilliunits !== expectedInflow) return false;
      if (outflowMilliunits !== expectedOutflow) return false;
      if (netMilliunits !== inflowMilliunits - outflowMilliunits) return false;

      const summary = previewSummary(classification);
      if (summary.rowCount !== movements.length) return false;
      if (summary.eligible !== candidateCount) return false;
      if (summary.provisional !== provisionalCount) return false;
      if (summary.skipped !== skippedCount) return false;
      if (summary.requiresReview !== rejectedCount + provisionalCount) return false;
      if (
        summary.eligible + summary.skipped + (summary.requiresReview - summary.provisional) !==
        summary.rowCount
      ) {
        return false;
      }

      const formatEur = (milliunits) => {
        const cents = milliunits / 10;
        const abs = Math.abs(cents);
        return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
      };
      if (summary.inflowEur !== formatEur(inflowMilliunits)) return false;
      if (summary.outflowEur !== formatEur(outflowMilliunits)) return false;
      if (summary.netEur !== formatEur(netMilliunits)) return false;
      return true;
    },
    { runs: 100, seed: 301 },
  );
});

test("PBT: prepareImport cutoff skips pre-cutoff movements and preserves preview classification parity at/after cutoff", async () => {
  await checkProperty(
    Arbitrary.all({
      movements: Arbitrary.array(movementArb, { minLength: 1, maxLength: 15 }),
      cutoff: validDateArb,
    }),
    ({ movements, cutoff }) => {
      const exportRead = { movements, includesWalletBalance: false };
      const preview = classifyMovements(exportRead, null);
      const prepared = prepareImport(exportRead, calendarDate(cutoff));

      if (prepared.refundsAdjusted !== preview.refundsAdjusted) return false;
      if (prepared.refundsUnresolved !== preview.refundsUnresolved) return false;
      if (prepared.movements.length !== preview.movements.length) return false;

      for (let i = 0; i < movements.length; i++) {
        const m = movements[i];
        const prepItem = prepared.movements[i];
        const prevItem = preview.movements[i];
        if (m.date._tag === "Valid" && m.date.calendarDate < cutoff) {
          if (prepItem._tag !== "SkippedMovement" || prepItem.reason !== "outside_import_period") {
            return false;
          }
        } else {
          assert.deepEqual(prepItem, prevItem);
        }
      }
      return true;
    },
    { runs: 100, seed: 302 },
  );
});

test("PBT: full refund of a unique mixed-funding purchase restores only wallet cash, even across cutoff and merchant casing", async () => {
  const arb = Arbitrary.all({
    wallet: intBetween(0, 50_000),
    meal: intBetween(0, 50_000),
    flex: intBetween(0, 50_000),
    daysBeforeRefund: intBetween(0, 90),
    purchaseBeforeCutoff: boolArb,
    extraSpaces: intBetween(1, 3),
  }).pipe(Arbitrary.filter(({ wallet, meal, flex }) => wallet + meal + flex > 0));

  await checkProperty(
    arb,
    ({ wallet, meal, flex, daysBeforeRefund, purchaseBeforeCutoff, extraSpaces }) => {
      const nominal = wallet + meal + flex;
      const refundInstant = Date.parse("2026-10-15T12:00:00.000Z");
      const purchaseInstant = refundInstant - daysBeforeRefund * DAY_MS;
      const refundDate = new Date(refundInstant).toISOString().slice(0, 10);
      const purchaseDate = new Date(purchaseInstant).toISOString().slice(0, 10);

      const purchase = {
        satispayMovementIdentifier: { _tag: "Unique", value: "purchase-1" },
        date: {
          _tag: "Valid",
          calendarDate: calendarDate(purchaseDate),
          instantMs: purchaseInstant,
        },
        nominalAmount: amountObj(-nominal),
        reportedWalletAmount: wallet === 0 ? absentObj : amountObj(-wallet),
        mealVoucherAmount: meal === 0 ? absentObj : amountObj(-meal),
        flexBenefitAmount: flex === 0 ? absentObj : amountObj(-flex),
        walletBalance: absentObj,
        satispayApproval: "approved",
        kind: "merchantPurchase",
        typeLabel: "🏬 a un Negozio",
        name: `  BOTTEGA${" ".repeat(extraSpaces)}CENTRALE `,
        description: "purchase",
      };
      const refund = {
        satispayMovementIdentifier: { _tag: "Unique", value: "refund-1" },
        date: {
          _tag: "Valid",
          calendarDate: calendarDate(refundDate),
          instantMs: refundInstant,
        },
        nominalAmount: amountObj(nominal),
        // Satispay over-reports nominal as Disponibilità on mixed refunds.
        reportedWalletAmount: amountObj(nominal),
        mealVoucherAmount: absentObj,
        flexBenefitAmount: absentObj,
        walletBalance: absentObj,
        satispayApproval: "approved",
        kind: "merchantRefund",
        typeLabel: "🔄 Rimborso",
        name: "bottega centrale",
        description: "refund",
      };

      const cutoff = calendarDate(purchaseBeforeCutoff ? refundDate : purchaseDate);
      const prepared = prepareImport(
        { movements: [refund, purchase], includesWalletBalance: false },
        cutoff,
      );

      const classifiedRefund = prepared.movements[0];
      if (prepared.refundsUnresolved !== 0) return false;
      if (prepared.refundsAdjusted !== (wallet !== nominal ? 1 : 0)) return false;

      if (wallet === 0) {
        return (
          classifiedRefund._tag === "SkippedMovement" &&
          classifiedRefund.reason === "zero_availability_movement"
        );
      }
      return (
        classifiedRefund._tag === "ImportCandidate" &&
        classifiedRefund.walletAmount === wallet &&
        classifiedRefund.amountMilliunits === wallet * 10
      );
    },
    { runs: 120, seed: 303 },
  );
});

test("PBT: sequential partial refunds conserve remaining wallet amount, mixed partials stay unsplit, and duplicates stay ambiguous", async () => {
  const arb = Arbitrary.all({
    purchaseWallet: intBetween(100, 30_000),
    refundChunks: Arbitrary.array(intBetween(1, 15_000), { minLength: 1, maxLength: 6 }),
    mixedWallet: intBetween(100, 10_000),
    mixedBenefit: intBetween(100, 10_000),
    partialRatioPct: intBetween(1, 99),
  });

  await checkProperty(
    arb,
    ({ purchaseWallet, refundChunks, mixedWallet, mixedBenefit, partialRatioPct }) => {
      // 1. Sequential approved refunds on a single wallet-only purchase.
      // Note: generated refunds are constrained to `satispayApproval: "approved"`.
      // Current `resolveWallets` does not filter out `notApproved` merchantRefund rows before
      // consuming `remainingNominal`/`remainingWallet` on the original purchase (reported separately).
      const baseMs = Date.parse("2026-08-01T12:00:00.000Z");
      const purchase = {
        satispayMovementIdentifier: { _tag: "Unique", value: "p-wallet" },
        date: { _tag: "Valid", calendarDate: calendarDate("2026-08-01"), instantMs: baseMs },
        nominalAmount: amountObj(-purchaseWallet),
        reportedWalletAmount: amountObj(-purchaseWallet),
        mealVoucherAmount: absentObj,
        flexBenefitAmount: absentObj,
        walletBalance: absentObj,
        satispayApproval: "approved",
        kind: "merchantPurchase",
        typeLabel: "purchase",
        name: "Wallet Store",
        description: "p",
      };
      // Build refunds in chronological order, then store reverse-chronological as in Satispay exports.
      const refunds = refundChunks.map((chunk, i) => {
        const ms = baseMs + (i + 1) * DAY_MS;
        return {
          satispayMovementIdentifier: { _tag: "Unique", value: `r-${i}` },
          date: {
            _tag: "Valid",
            calendarDate: calendarDate(new Date(ms).toISOString().slice(0, 10)),
            instantMs: ms,
          },
          nominalAmount: amountObj(chunk),
          reportedWalletAmount: amountObj(chunk),
          mealVoucherAmount: absentObj,
          flexBenefitAmount: absentObj,
          walletBalance: absentObj,
          satispayApproval: "approved",
          kind: "merchantRefund",
          typeLabel: "refund",
          name: "Wallet Store",
          description: `r-${i}`,
        };
      });

      const seq = classifyMovements({
        movements: [...refunds].reverse().concat([purchase]),
        includesWalletBalance: false,
      });

      let remaining = purchaseWallet;
      let totalConfirmed = 0;
      for (let i = 0; i < refundChunks.length; i++) {
        const chunk = refundChunks[i];
        const classified = seq.movements.find((m) => m.movement.description === `r-${i}`);
        if (!classified) return false;
        if (chunk <= remaining) {
          if (classified._tag !== "ImportCandidate" || classified.walletAmount !== chunk) {
            return false;
          }
          remaining -= chunk;
          totalConfirmed += chunk;
        } else {
          if (
            classified._tag !== "ProvisionalTransaction" ||
            classified.reason !== "refund_exceeds_remaining_amount" ||
            classified.provisionalWalletAmount !== chunk
          ) {
            return false;
          }
        }
      }
      if (totalConfirmed > purchaseWallet) return false;

      // 2. Strict partial refund on a mixed-funding purchase -> partial_refund_split_unknown.
      const mixedNominal = mixedWallet + mixedBenefit;
      const partialAmount = Math.max(
        1,
        Math.min(mixedNominal - 1, Math.floor((mixedNominal * partialRatioPct) / 100)),
      );
      const mixedPurchase = {
        ...purchase,
        satispayMovementIdentifier: { _tag: "Unique", value: "p-mixed" },
        nominalAmount: amountObj(-mixedNominal),
        reportedWalletAmount: amountObj(-mixedWallet),
        mealVoucherAmount: amountObj(-mixedBenefit),
        name: "Mixed Cafe",
      };
      const mixedRefund = {
        ...refunds[0],
        satispayMovementIdentifier: { _tag: "Unique", value: "r-mixed" },
        nominalAmount: amountObj(partialAmount),
        reportedWalletAmount: amountObj(partialAmount),
        name: "Mixed Cafe",
      };
      const mixedRes = classifyMovements({
        movements: [mixedRefund, mixedPurchase],
        includesWalletBalance: false,
      });
      if (
        mixedRes.movements[0]._tag !== "ProvisionalTransaction" ||
        mixedRes.movements[0].reason !== "partial_refund_split_unknown"
      ) {
        return false;
      }

      // 3. Two identical-merchant purchases matching a refund -> ambiguous_refund_purchase.
      const dupP1 = {
        ...purchase,
        satispayMovementIdentifier: { _tag: "Unique", value: "p-dup-1" },
        date: { _tag: "Valid", calendarDate: calendarDate("2026-08-01"), instantMs: baseMs },
        name: "Ambiguous Shop",
      };
      const dupP2 = {
        ...purchase,
        satispayMovementIdentifier: { _tag: "Unique", value: "p-dup-2" },
        date: {
          _tag: "Valid",
          calendarDate: calendarDate("2026-08-02"),
          instantMs: baseMs + DAY_MS,
        },
        name: "Ambiguous Shop",
      };
      const ambRefund = {
        ...refunds[0],
        satispayMovementIdentifier: { _tag: "Unique", value: "r-amb" },
        date: {
          _tag: "Valid",
          calendarDate: calendarDate("2026-08-03"),
          instantMs: baseMs + 2 * DAY_MS,
        },
        nominalAmount: amountObj(purchaseWallet),
        reportedWalletAmount: amountObj(purchaseWallet),
        name: "Ambiguous Shop",
      };
      const ambRes = classifyMovements({
        movements: [ambRefund, dupP2, dupP1],
        includesWalletBalance: false,
      });
      return (
        ambRes.movements[0]._tag === "ProvisionalTransaction" &&
        ambRes.movements[0].reason === "ambiguous_refund_purchase"
      );
    },
    { runs: 90, seed: 304 },
  );
});

test("PBT: 90-day refund window is inclusive on both ends and excludes purchases outside it", async () => {
  const arb = Arbitrary.all({
    refundDate: validDateArb,
    offsetKind: Arbitrary.schema(
      Schema.Literals(["exact_start", "inside", "exact_end", "too_old", "in_future"]),
    ),
    insideMs: intBetween(1, REFUND_WINDOW_MS - 1),
    outsideMs: intBetween(1, 30 * DAY_MS),
    wallet: intBetween(100, 10_000),
    benefit: intBetween(100, 10_000),
  });

  await checkProperty(
    arb,
    ({ refundDate, offsetKind, insideMs, outsideMs, wallet, benefit }) => {
      const refundMs = Date.parse(`${refundDate}T12:00:00.000Z`);
      let purchaseMs;
      let shouldMatch;
      switch (offsetKind) {
        case "exact_start":
          purchaseMs = refundMs - REFUND_WINDOW_MS;
          shouldMatch = true;
          break;
        case "inside":
          purchaseMs = refundMs - insideMs;
          shouldMatch = true;
          break;
        case "exact_end":
          purchaseMs = refundMs;
          shouldMatch = true;
          break;
        case "too_old":
          purchaseMs = refundMs - REFUND_WINDOW_MS - outsideMs;
          shouldMatch = false;
          break;
        case "in_future":
          purchaseMs = refundMs + outsideMs;
          shouldMatch = false;
          break;
      }
      const purchaseDateStr = new Date(purchaseMs).toISOString().slice(0, 10);
      const nominal = wallet + benefit;

      const refund = {
        satispayMovementIdentifier: { _tag: "Unique", value: "r-win" },
        date: { _tag: "Valid", calendarDate: calendarDate(refundDate), instantMs: refundMs },
        nominalAmount: amountObj(nominal),
        reportedWalletAmount: amountObj(nominal),
        mealVoucherAmount: absentObj,
        flexBenefitAmount: absentObj,
        walletBalance: absentObj,
        satispayApproval: "approved",
        kind: "merchantRefund",
        typeLabel: "refund",
        name: "Window Shop",
        description: "refund",
      };
      const purchase = {
        satispayMovementIdentifier: { _tag: "Unique", value: "p-win" },
        date: {
          _tag: "Valid",
          calendarDate: calendarDate(purchaseDateStr),
          instantMs: purchaseMs,
        },
        nominalAmount: amountObj(-nominal),
        reportedWalletAmount: amountObj(-wallet),
        mealVoucherAmount: amountObj(-benefit),
        flexBenefitAmount: absentObj,
        walletBalance: absentObj,
        satispayApproval: "approved",
        kind: "merchantPurchase",
        typeLabel: "purchase",
        name: "Window Shop",
        description: "purchase",
      };

      const res = classifyMovements({
        movements: [refund, purchase],
        includesWalletBalance: false,
      });
      const item = res.movements[0];
      if (shouldMatch) {
        return item._tag === "ImportCandidate" && item.walletAmount === wallet;
      }
      return (
        item._tag === "ProvisionalTransaction" &&
        item.reason === "refund_purchase_not_in_export" &&
        item.provisionalWalletAmount === nominal
      );
    },
    { runs: 100, seed: 305 },
  );
});

test("PBT: walletBalanceCheck confirms consistent ledgers, pinpoints exact discrepancies, and detects order violations", async () => {
  const stepArb = Arbitrary.all({
    deltaCents: intBetween(-50_000, 50_000),
    omitSnapshot: boolArb,
    gapMinutes: intBetween(1, 1_440),
  });

  await checkProperty(
    Arbitrary.all({
      initialBalance: intBetween(0, 500_000),
      steps: Arbitrary.array(stepArb, { minLength: 2, maxLength: 14 }),
      perturbation: intBetween(-10_000, 10_000).pipe(Arbitrary.filter((n) => n !== 0)),
    }),
    ({ initialBalance, steps, perturbation }) => {
      // Build chronological ledger, then reverse to Satispay reverse-chronological export order.
      let runningBalance = initialBalance;
      let cursorMs = Date.parse("2026-06-01T00:00:00.000Z");
      const chrono = steps.map((step, i) => {
        cursorMs += step.gapMinutes * 60 * 1000;
        runningBalance += step.deltaCents;
        const isEndpoint = i === 0 || i === steps.length - 1;
        const dateStr = new Date(cursorMs).toISOString().slice(0, 10);
        return {
          satispayMovementIdentifier: { _tag: "Unique", value: `bal-${i}` },
          date: { _tag: "Valid", calendarDate: calendarDate(dateStr), instantMs: cursorMs },
          nominalAmount: amountObj(step.deltaCents),
          reportedWalletAmount: step.deltaCents === 0 ? absentObj : amountObj(step.deltaCents),
          mealVoucherAmount: absentObj,
          flexBenefitAmount: absentObj,
          walletBalance: !isEndpoint && step.omitSnapshot ? absentObj : amountObj(runningBalance),
          satispayApproval: "approved",
          kind: "other",
          typeLabel: "Altro",
          name: "Wallet",
          description: `step-${i}`,
        };
      });

      const reverseChrono = [...chrono].reverse();
      const okCheck = classifyMovements({
        movements: reverseChrono,
        includesWalletBalance: true,
      }).balanceCheck;
      if (okCheck.status !== "ok") return false;
      if (okCheck.discrepancyMilliunits !== 0) return false;
      if (okCheck.expectedChangeMilliunits !== okCheck.calculatedChangeMilliunits) return false;

      // Perturb the most recent snapshot -> exact mismatch.
      const perturbed = reverseChrono.map((m, idx) =>
        idx === 0 ? { ...m, walletBalance: amountObj(m.walletBalance.cents + perturbation) } : m,
      );
      const mismatchCheck = classifyMovements({
        movements: perturbed,
        includesWalletBalance: true,
      }).balanceCheck;
      if (mismatchCheck.status !== "mismatch") return false;
      if (mismatchCheck.discrepancyMilliunits !== perturbation * 10) return false;

      // Swap first two rows (strictly decreasing timestamps become increasing) -> unavailable.
      const misordered = [reverseChrono[1], reverseChrono[0], ...reverseChrono.slice(2)];
      const orderCheck = classifyMovements({
        movements: misordered,
        includesWalletBalance: true,
      }).balanceCheck;
      return (
        orderCheck.status === "unavailable" &&
        orderCheck.reason === "export_not_reverse_chronological"
      );
    },
    { runs: 90, seed: 306 },
  );
});

// ============================================================================
// Group D: YNAB Transaction Mapping, Import Identity, Batching & Idempotency
// ============================================================================

test("PBT: importIdentity always produces 36-char SPS:<32 hex>, is deterministic, and separates distinct ids", async () => {
  const arb = Arbitrary.all({
    idA: shortTokenArb(1, 48),
    idB: shortTokenArb(1, 48),
  }).pipe(Arbitrary.filter(({ idA, idB }) => idA !== idB));

  await checkProperty(
    arb,
    ({ idA, idB }) =>
      Effect.gen(function* () {
        const hashA1 = yield* importIdentity(idA);
        const hashA2 = yield* importIdentity(idA);
        const hashB = yield* importIdentity(idB);
        if (!/^SPS:[0-9a-f]{32}$/.test(hashA1)) return false;
        if (!/^SPS:[0-9a-f]{32}$/.test(hashB)) return false;
        if (hashA1.length !== 36 || hashB.length !== 36) return false;
        if (hashA1 !== hashA2) return false;
        if (hashA1 === hashB) return false;
        return true;
      }),
    { runs: 100, seed: 401 },
  );
});

test("PBT: toYnabTransaction enforces ADR 0001 review/field bounds and matches buildPreparedImport projection", async () => {
  const ambiguityArb = Arbitrary.schema(
    Schema.Literals([
      "ambiguous_refund_purchase",
      "refund_purchase_not_in_export",
      "refund_purchase_funding_mismatch",
      "invalid_refund_details",
      "refund_exceeds_remaining_amount",
      "partial_refund_split_unknown",
    ]),
  );

  const arb = Arbitrary.all({
    id: shortTokenArb(1, 24),
    date: validDateArb,
    cents: intBetween(-500_000, 500_000).pipe(Arbitrary.filter((c) => c !== 0)),
    kind: Arbitrary.schema(
      Schema.Literals(["merchantPurchase", "merchantRefund", "cashback", "other"]),
    ),
    otherTypeLabel: Arbitrary.schema(Schema.Literals(["", "Altro", "🏦 Dalla Banca"])),
    nameLen: intBetween(0, 120),
    descLen: intBetween(0, 600),
    provisional: boolArb,
    reason: ambiguityArb,
    accountId: Arbitrary.schema(YnabAccountIdSchema),
  });

  await checkProperty(
    arb,
    ({ id, date, cents, kind, otherTypeLabel, nameLen, descLen, provisional, reason, accountId }) =>
      Effect.gen(function* () {
        const typeLabel =
          kind === "cashback"
            ? "🎖️ Punti"
            : kind === "merchantPurchase"
              ? "🏬 a un Negozio"
              : kind === "merchantRefund"
                ? "🔄 Rimborso"
                : otherTypeLabel;
        const name = "N".repeat(nameLen);
        const description = "D".repeat(descLen);
        const movement = {
          satispayMovementIdentifier: { _tag: "Unique", value: id },
          date: makeDateObj(date),
          nominalAmount: amountObj(cents),
          reportedWalletAmount: amountObj(cents),
          mealVoucherAmount: absentObj,
          flexBenefitAmount: absentObj,
          walletBalance: absentObj,
          satispayApproval: "approved",
          kind,
          typeLabel,
          name,
          description,
        };
        const amountMilliunits = centsToMilliunits(makeCents(cents));
        const candidate = provisional
          ? {
              _tag: "ProvisionalTransaction",
              movement,
              provisionalWalletAmount: makeCents(cents),
              amountMilliunits,
              reason,
            }
          : {
              _tag: "ImportCandidate",
              movement,
              walletAmount: makeCents(cents),
              amountMilliunits,
            };

        const tx = yield* toYnabTransaction(candidate, accountId);

        if (tx.accountId !== accountId) return false;
        if (tx.date !== date) return false;
        if (tx.amountMilliunits !== amountMilliunits) return false;
        if (tx.approved !== false) return false;
        if (tx.payee.length < 1 || tx.payee.length > 80) return false;
        if (!/^SPS:[0-9a-f]{32}$/.test(tx.importId)) return false;

        if (amountMilliunits > 0 && kind === "cashback") {
          if (tx.payee !== "Satispay Cashback") return false;
        }

        if (provisional) {
          if (tx.cleared !== "uncleared") return false;
          if (tx.flagColor !== "orange") return false;
          if (!tx.memo || !tx.memo.startsWith("[Satispay review] ")) return false;
          if (tx.memo.length > 500) return false;
        } else {
          if (tx.cleared !== "cleared") return false;
          if (tx.flagColor !== undefined) return false;
          if (description === "" && tx.memo !== undefined) return false;
          if (tx.memo !== undefined && tx.memo.length > 200) return false;
        }

        // Cross-check non-provisional projection parity against buildPreparedImport.
        if (!provisional && kind !== "merchantRefund") {
          const built = buildPreparedImport(
            [
              ["Data", "Nome", "Descrizione", "Importo", "Tipo", "Stato", "Disponibilità", "ID"],
              [date, name, description, cents / 100, typeLabel, "✅ Approvato", cents / 100, id],
            ],
            "1970-01-01",
          );
          if (built.candidates.length !== 1) return false;
          const projected = built.candidates[0];
          if (projected.amountMilliunits !== tx.amountMilliunits) return false;
          if (projected.date !== tx.date) return false;
          if (projected.memo !== (tx.memo ?? "")) return false;
          if (projected.payee !== tx.payee) return false;
        }

        return true;
      }),
    { runs: 100, seed: 402 },
  );
});

const makeCandidateMovement = (id, date, cents) => {
  const brandedCents = makeCents(cents);
  return {
    _tag: "ImportCandidate",
    movement: {
      satispayMovementIdentifier: { _tag: "Unique", value: id },
      date: makeDateObj(date),
      nominalAmount: amountObj(cents),
      reportedWalletAmount: amountObj(cents),
      mealVoucherAmount: absentObj,
      flexBenefitAmount: absentObj,
      walletBalance: absentObj,
      satispayApproval: "approved",
      kind: "other",
      typeLabel: "Altro",
      name: "Shop",
      description: "",
    },
    walletAmount: brandedCents,
    amountMilliunits: centsToMilliunits(brandedCents),
  };
};

const makePreparedFromCandidates = (candidates) => ({
  movements: candidates,
  refundsAdjusted: 0,
  refundsUnresolved: 0,
  balanceCheck: { status: "unavailable", reason: "insufficient_balance_snapshots" },
  totals: {
    _tag: "Exact",
    inflowMilliunits: 0,
    outflowMilliunits: 0,
    netMilliunits: 0,
  },
  importCutoff: calendarDate("1970-01-01"),
});

const validImportEnv = {
  YNAB_TOKEN: "synthetic-token",
  YNAB_PLAN_ID: "plan-1",
  YNAB_ACCOUNT_ID: "acc-1",
  YNAB_WRITE_ENABLED: "true",
  YNAB_IMPORT_FROM: "1970-01-01",
};

const validSatispayAccount = {
  id: "acc-1",
  name: "Satispay Cash",
  onBudget: true,
  closed: false,
  deleted: false,
};

test("PBT: importPrepared enforces deterministic ordering, batching <= 500, single-attempt failure stop, and outcome conservation", async () => {
  // Small shared-date pool forces frequent same-date tie-breaking on satispayId.
  const sharedDateArb = Arbitrary.schema(
    Schema.Literals(["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04"]),
  );
  const itemArb = Arbitrary.all({
    date: sharedDateArb,
    idPrefix: shortTokenArb(1, 6),
    cents: intBetween(-50_000, 50_000).pipe(Arbitrary.filter((c) => c !== 0)),
  });

  const failureModeArb = Arbitrary.schema(
    Schema.Literals(["none", "http_400", "http_503", "network", "timeout"]),
  );

  // Small/medium runs verifying (date, satispayId) ordering, single-attempt execution, conservation, and failure classification.
  await checkProperty(
    Arbitrary.all({
      items: Arbitrary.array(itemArb, { minLength: 0, maxLength: 14 }),
      dupRatioPct: intBetween(0, 100),
      failureMode: failureModeArb,
    }),
    ({ items, dupRatioPct, failureMode }) =>
      Effect.gen(function* () {
        const candidates = items.map((item, i) =>
          makeCandidateMovement(
            `${item.idPrefix}-${String(i).padStart(3, "0")}`,
            item.date,
            item.cents,
          ),
        );
        const reversed = [...candidates].reverse();

        const runWith = (list, failMode) =>
          Effect.gen(function* () {
            const batches = [];
            const gatewayLayer = Layer.succeed(YnabGateway, {
              listAccounts: () => Effect.succeed([validSatispayAccount]),
              readAccount: () => Effect.succeed(validSatispayAccount),
              createImportBatch: ({ transactions }) =>
                // Count each actual Effect execution so retries cannot go undetected.
                Effect.suspend(() => {
                  batches.push(transactions);
                  if (failMode !== "none") {
                    const reason =
                      failMode === "http_400"
                        ? { _tag: "Http", status: 400 }
                        : failMode === "http_503"
                          ? { _tag: "Http", status: 503 }
                          : failMode === "network"
                            ? { _tag: "Network" }
                            : { _tag: "Timeout" };
                    return Effect.fail(
                      new YnabGatewayError({ operation: "createImportBatch", reason }),
                    );
                  }
                  const dupCount = Math.floor((transactions.length * dupRatioPct) / 100);
                  return Effect.succeed({
                    transactionIds: transactions.slice(dupCount).map((_, idx) => `tx-${idx}`),
                    duplicateImportIds: transactions.slice(0, dupCount).map((t) => t.importId),
                  });
                }),
            });

            const result = yield* importPrepared(makePreparedFromCandidates(list)).pipe(
              Effect.provide(Layer.merge(appConfigLayer(validImportEnv), gatewayLayer)),
              Effect.result,
            );
            return { result, batches };
          });

        const forward = yield* runWith(candidates, failureMode);
        const backward = yield* runWith(reversed, failureMode);

        // Permuting input order must yield identical submitted transaction sequences.
        assert.deepEqual(forward.batches, backward.batches);

        const total = candidates.length;
        if (total === 0) {
          return (
            forward.batches.length === 0 &&
            forward.result._tag === "Success" &&
            forward.result.success.confirmed === 0 &&
            forward.result.success.unattempted === 0
          );
        }

        // Single-attempt policy: total <= 14 fits in one batch and must never be retried.
        if (forward.batches.length !== 1) return false;

        // Verify exact ascending (date, satispayId) ordering including same-date ID tie-breaks.
        const expectedSorted = [...candidates].sort((left, right) => {
          const leftDate = left.movement.date.calendarDate;
          const rightDate = right.movement.date.calendarDate;
          const leftId = left.movement.satispayMovementIdentifier.value;
          const rightId = right.movement.satispayMovementIdentifier.value;
          return leftDate.localeCompare(rightDate) || leftId.localeCompare(rightId);
        });
        const expectedImportIds = yield* Effect.forEach(
          expectedSorted,
          (candidate) => importIdentity(candidate.movement.satispayMovementIdentifier.value),
          { concurrency: 4 },
        );
        const submittedFlat = forward.batches.flat();
        if (submittedFlat.length !== expectedImportIds.length) return false;
        for (let i = 0; i < submittedFlat.length; i++) {
          if (submittedFlat[i].importId !== expectedImportIds[i]) return false;
          if (submittedFlat[i].date !== expectedSorted[i].movement.date.calendarDate) return false;
        }

        if (failureMode === "none") {
          if (forward.result._tag !== "Success") return false;
          const outcome = forward.result.success;
          if (
            outcome.confirmed + outcome.uncertain + outcome.failed + outcome.unattempted !==
            total
          ) {
            return false;
          }
          if (outcome.confirmed !== total || outcome.uncertain !== 0 || outcome.failed !== 0) {
            return false;
          }
          const counts = reportedImportCounts(outcome);
          if (counts.submitted + counts.notAttempted !== total) return false;
          if (counts.processed !== outcome.confirmed - outcome.duplicate) return false;
          return true;
        }

        if (forward.result._tag !== "Failure") return false;
        const err = forward.result.failure;
        if (err._tag !== "ImportBatchError") return false;
        const outcome = err.outcome;
        if (
          outcome.confirmed + outcome.uncertain + outcome.failed + outcome.unattempted !==
          total
        ) {
          return false;
        }
        if (failureMode === "http_400") {
          return (
            err.failure._tag === "Rejected" && outcome.failed === total && outcome.uncertain === 0
          );
        }
        return (
          err.failure._tag === "Uncertain" && outcome.uncertain === total && outcome.failed === 0
        );
      }),
    { runs: 60, seed: 403 },
  );

  // Multi-batch boundary check (> 500 candidates): verifies 500-cap, exact slice import_ids, and single-attempt stop-on-first-failure.
  await checkProperty(
    Arbitrary.all({
      count: Arbitrary.schema(Schema.Literals([500, 501, 1000, 1001, 1050])),
      failAtBatch: intBetween(0, 3),
      isRejected: boolArb,
    }),
    ({ count, failAtBatch, isRejected }) =>
      Effect.gen(function* () {
        const candidates = Array.from({ length: count }, (_, i) =>
          makeCandidateMovement(`mb-${String(i).padStart(4, "0")}`, "2026-10-01", -100 - i),
        );
        const expectedImportIds = yield* Effect.forEach(
          candidates,
          (candidate) => importIdentity(candidate.movement.satispayMovementIdentifier.value),
          { concurrency: 8 },
        );
        const sentBatches = [];
        const gatewayLayer = Layer.succeed(YnabGateway, {
          listAccounts: () => Effect.succeed([validSatispayAccount]),
          readAccount: () => Effect.succeed(validSatispayAccount),
          createImportBatch: ({ transactions }) =>
            // Suspend so each Effect execution (including any retry) is recorded.
            Effect.suspend(() => {
              const batchIndex = sentBatches.length;
              sentBatches.push(transactions.map((t) => t.importId));
              if (batchIndex >= failAtBatch) {
                const reason = isRejected
                  ? { _tag: "Http", status: 422 }
                  : { _tag: "Http", status: 502 };
                return Effect.fail(
                  new YnabGatewayError({ operation: "createImportBatch", reason }),
                );
              }
              return Effect.succeed({
                transactionIds: transactions.map((_, idx) => `t-${batchIndex}-${idx}`),
                duplicateImportIds: [],
              });
            }),
        });

        const totalBatches = Math.ceil(count / 500);
        const res = yield* importPrepared(makePreparedFromCandidates(candidates)).pipe(
          Effect.provide(Layer.merge(appConfigLayer(validImportEnv), gatewayLayer)),
          Effect.result,
        );

        // Every attempted batch must be in [1, 500] and match the exact expected slice of import_ids.
        const expectedBatchCount = failAtBatch >= totalBatches ? totalBatches : failAtBatch + 1;
        if (sentBatches.length !== expectedBatchCount) return false;
        for (let b = 0; b < sentBatches.length; b++) {
          const slice = sentBatches[b];
          if (slice.length < 1 || slice.length > 500) return false;
          const expectedSlice = expectedImportIds.slice(b * 500, b * 500 + 500);
          if (slice.length !== expectedSlice.length) return false;
          for (let i = 0; i < slice.length; i++) {
            if (slice[i] !== expectedSlice[i]) return false;
          }
        }

        if (failAtBatch >= totalBatches) {
          if (res._tag !== "Success") return false;
          return res.success.confirmed === count && res.success.unattempted === 0;
        }

        if (res._tag !== "Failure" || res.failure._tag !== "ImportBatchError") return false;
        const { outcome } = res.failure;
        if (
          outcome.confirmed + outcome.uncertain + outcome.failed + outcome.unattempted !==
          count
        ) {
          return false;
        }
        const expectedConfirmed = failAtBatch * 500;
        const failedSize = sentBatches[failAtBatch].length;
        if (outcome.confirmed !== expectedConfirmed) return false;
        if (isRejected) {
          return outcome.failed === failedSize && outcome.uncertain === 0;
        }
        return outcome.uncertain === failedSize && outcome.failed === 0;
      }),
    { runs: 15, seed: 404 },
  );
});

test("PBT: re-importing the same or overlapping prepared import is strictly idempotent by importId", async () => {
  const movementSpecArb = Arbitrary.all({
    id: shortTokenArb(4, 14),
    date: validDateArb,
    cents: intBetween(-50_000, 50_000).pipe(Arbitrary.filter((c) => c !== 0)),
  });

  await checkProperty(
    Arbitrary.all({
      firstBatch: Arbitrary.array(movementSpecArb, { minLength: 1, maxLength: 10 }),
      extraBatch: Arbitrary.array(movementSpecArb, { minLength: 0, maxLength: 6 }),
    }),
    ({ firstBatch, extraBatch }) =>
      Effect.gen(function* () {
        // Deduplicate generated IDs so all inputs represent valid Unique Satispay movements.
        const uniqueFirst = [...new Map(firstBatch.map((m) => [m.id, m])).values()];
        const firstIds = new Set(uniqueFirst.map((m) => m.id));
        const uniqueExtra = [
          ...new Map(extraBatch.filter((m) => !firstIds.has(m.id)).map((m) => [m.id, m])).values(),
        ];

        const storedByImportId = new Map();
        const statefulGateway = Layer.succeed(YnabGateway, {
          listAccounts: () => Effect.succeed([validSatispayAccount]),
          readAccount: () => Effect.succeed(validSatispayAccount),
          createImportBatch: ({ transactions }) =>
            Effect.suspend(() => {
              const createdIds = [];
              const duplicateImportIds = [];
              for (const tx of transactions) {
                if (storedByImportId.has(tx.importId)) {
                  duplicateImportIds.push(tx.importId);
                } else {
                  storedByImportId.set(tx.importId, tx);
                  createdIds.push(`ynab-${storedByImportId.size}`);
                }
              }
              return Effect.succeed({ transactionIds: createdIds, duplicateImportIds });
            }),
        });
        const layer = Layer.merge(appConfigLayer(validImportEnv), statefulGateway);

        const firstPrepared = makePreparedFromCandidates(
          uniqueFirst.map((m) => makeCandidateMovement(m.id, m.date, m.cents)),
        );
        const overlappingPrepared = makePreparedFromCandidates(
          [...uniqueFirst, ...uniqueExtra].map((m) => makeCandidateMovement(m.id, m.date, m.cents)),
        );

        const run1 = yield* importPrepared(firstPrepared).pipe(Effect.provide(layer));
        const run2 = yield* importPrepared(firstPrepared).pipe(Effect.provide(layer));
        const run3 = yield* importPrepared(overlappingPrepared).pipe(Effect.provide(layer));

        if (run1.confirmed !== uniqueFirst.length || run1.duplicate !== 0) return false;
        // Exact repeat: 100% duplicates, 0 processed.
        if (run2.confirmed !== uniqueFirst.length || run2.duplicate !== uniqueFirst.length) {
          return false;
        }
        if (reportedImportCounts(run2).processed !== 0) return false;
        // Overlapping export: only genuinely new movements are processed.
        if (run3.confirmed !== uniqueFirst.length + uniqueExtra.length) return false;
        if (run3.duplicate !== uniqueFirst.length) return false;
        if (reportedImportCounts(run3).processed !== uniqueExtra.length) return false;
        if (storedByImportId.size !== uniqueFirst.length + uniqueExtra.length) return false;
        return true;
      }),
    { runs: 60, seed: 405 },
  );
});

// ============================================================================
// Group E: Arbitrary & Adversarial Unicode/Cell Input Robustness
// ============================================================================

const unicodeNoisePool = [
  "a",
  "Z",
  "0",
  "9",
  ".",
  ",",
  "+",
  "-",
  "−",
  "(",
  ")",
  "€",
  " ",
  "\u00a0",
  "\t",
  "\n",
  "\r",
  "\0",
  "à",
  "è",
  "ù",
  "🍕",
  "🏬",
  "🔄",
  "/",
  "\\",
  '"',
  "'",
  "e",
  "E",
];

const unicodeNoiseArb = (minLength = 0, maxLength = 32) =>
  Arbitrary.array(intBetween(0, unicodeNoisePool.length - 1), { minLength, maxLength }).pipe(
    Arbitrary.map((indices) => indices.map((i) => unicodeNoisePool[i]).join("")),
  );

const arbitraryUnicodeStringArb = Arbitrary.all({
  mode: Arbitrary.schema(
    Schema.Literals(["schema", "noise", "combined", "proto", "long", "blank"]),
  ),
  raw: Arbitrary.schema(Schema.String),
  noise: unicodeNoiseArb(0, 32),
  protoKey: Arbitrary.schema(
    Schema.Literals(["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty", "-"]),
  ),
  repeatCount: intBetween(1, 14),
}).pipe(
  Arbitrary.map(({ mode, raw, noise, protoKey, repeatCount }) => {
    switch (mode) {
      case "schema":
        return raw;
      case "noise":
        return noise;
      case "combined":
        return `${raw}${noise}`;
      case "proto":
        return protoKey;
      case "long":
        return (noise || "🍕Caffè ").repeat(repeatCount);
      case "blank":
        return " \t\n\u00a0".repeat(repeatCount % 4);
    }
  }),
);

test("PBT: primitive parsers are total, NaN-free, and safe-integer bounded on arbitrary adversarial inputs", async () => {
  const unknownValueArb = Arbitrary.all({
    kind: Arbitrary.schema(
      Schema.Literals([
        "string",
        "number",
        "nan",
        "posInf",
        "negInf",
        "negZero",
        "bool",
        "null",
        "undefined",
        "invalidDate",
        "validDate",
        "object",
      ]),
    ),
    str: arbitraryUnicodeStringArb,
    num: Arbitrary.schema(Schema.Number),
    bool: boolArb,
    dateStr: validDateArb,
  }).pipe(
    Arbitrary.map(({ kind, str, num, bool, dateStr }) => {
      switch (kind) {
        case "string":
          return str;
        case "number":
          return num;
        case "nan":
          return Number.NaN;
        case "posInf":
          return Number.POSITIVE_INFINITY;
        case "negInf":
          return Number.NEGATIVE_INFINITY;
        case "negZero":
          return -0;
        case "bool":
          return bool;
        case "null":
          return null;
        case "undefined":
          return undefined;
        case "invalidDate":
          return new Date(Number.NaN);
        case "validDate":
          return new Date(`${dateStr}T12:00:00.000Z`);
        case "object":
          return { raw: str };
      }
    }),
  );

  await checkProperty(
    Arbitrary.all({ value: unknownValueArb, str: arbitraryUnicodeStringArb }),
    ({ value, str }) => {
      const parsedNum = parseLocalizedNumber(value);
      if (parsedNum !== null && (typeof parsedNum !== "number" || !Number.isFinite(parsedNum))) {
        return false;
      }

      const parsedCents = parseCents(value);
      if (parsedCents !== null) {
        if (!Number.isSafeInteger(parsedCents)) return false;
        if (parsedNum === null) return false;
        const milliunits = centsToMilliunits(parsedCents);
        if (milliunits !== null) {
          if (!Number.isSafeInteger(milliunits)) return false;
          if (milliunits !== parsedCents * 10) return false;
          if (Math.sign(milliunits) !== Math.sign(parsedCents)) return false;
        }
      }

      const parsedDate = calendarDate(str);
      if (parsedDate !== null) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(parsedDate)) return false;
        const roundTrip = new Date(`${parsedDate}T00:00:00.000Z`);
        if (Number.isNaN(roundTrip.valueOf())) return false;
        if (roundTrip.toISOString().slice(0, 10) !== parsedDate) return false;
      }

      const parsedId = satispayTransactionId(str);
      const trimmed = str.trim();
      if (trimmed === "") {
        if (parsedId !== null) return false;
      } else {
        if (parsedId !== trimmed) return false;
      }
      return true;
    },
    { runs: 250, seed: 501 },
  );
});

test("PBT: importIdentity handles arbitrary Unicode, control chars, and prototype keys deterministically", async () => {
  const arb = Arbitrary.all({
    a: arbitraryUnicodeStringArb,
    b: arbitraryUnicodeStringArb,
  }).pipe(Arbitrary.filter(({ a, b }) => a !== b));

  await checkProperty(
    arb,
    ({ a, b }) =>
      Effect.gen(function* () {
        const hashA1 = yield* importIdentity(a);
        const hashA2 = yield* importIdentity(a);
        const hashB = yield* importIdentity(b);
        if (!/^SPS:[0-9a-f]{32}$/.test(hashA1)) return false;
        if (!/^SPS:[0-9a-f]{32}$/.test(hashB)) return false;
        if (hashA1 !== hashA2) return false;
        if (hashA1 === hashB) return false;
        return true;
      }),
    { runs: 120, seed: 502 },
  );
});

test("PBT: parseSatispayExport -> prepareImport -> toYnabTransaction stays total, NaN-free, and bounded on arbitrary cells and Unicode", async () => {
  const arbitraryCellArb = Arbitrary.all({
    kind: Arbitrary.schema(
      Schema.Literals([
        "string",
        "centsNumber",
        "rawNumber",
        "nan",
        "inf",
        "validDate",
        "invalidDate",
        "bool",
        "null",
        "undefined",
      ]),
    ),
    str: arbitraryUnicodeStringArb,
    cents: intBetween(-500_000, 500_000),
    rawNum: Arbitrary.schema(Schema.Number),
    dateStr: validDateArb,
    bool: boolArb,
  }).pipe(
    Arbitrary.map(({ kind, str, cents, rawNum, dateStr, bool }) => {
      switch (kind) {
        case "string":
          return str;
        case "centsNumber":
          return cents / 100;
        case "rawNumber":
          return rawNum;
        case "nan":
          return Number.NaN;
        case "inf":
          return Number.POSITIVE_INFINITY;
        case "validDate":
          return new Date(`${dateStr}T10:00:00.000Z`);
        case "invalidDate":
          return new Date(Number.NaN);
        case "bool":
          return bool;
        case "null":
          return null;
        case "undefined":
          return undefined;
      }
    }),
  );

  // Mix fully adversarial rows with semi-valid rows that carry arbitrary Unicode names/descriptions/typeLabels/IDs
  // so both early rejection paths and full YNAB transaction mapping are exercised.
  const fuzzRowArb = Arbitrary.all({
    semiValid: boolArb,
    dateCell: arbitraryCellArb,
    validDate: validDateArb,
    name: arbitraryUnicodeStringArb,
    description: arbitraryUnicodeStringArb,
    amountCell: arbitraryCellArb,
    cents: intBetween(-500_000, 500_000).pipe(Arbitrary.filter((c) => c !== 0)),
    typeLabel: arbitraryUnicodeStringArb,
    kindPick: Arbitrary.schema(
      Schema.Literals(["arbitrary", "🏬 a un Negozio", "🔄 Rimborso", "🎖️ Punti"]),
    ),
    statusCell: arbitraryCellArb,
    walletCell: arbitraryCellArb,
    mealCell: arbitraryCellArb,
    flexCell: arbitraryCellArb,
    balanceCell: arbitraryCellArb,
    idCell: arbitraryCellArb,
    unicodeId: arbitraryUnicodeStringArb,
  }).pipe(
    Arbitrary.map((r) => {
      if (!r.semiValid) {
        return [
          r.dateCell,
          r.name,
          r.description,
          r.amountCell,
          r.typeLabel,
          r.statusCell,
          r.walletCell,
          r.mealCell,
          r.flexCell,
          r.balanceCell,
          r.idCell,
        ];
      }
      const type = r.kindPick === "arbitrary" ? r.typeLabel : r.kindPick;
      return [
        r.validDate,
        r.name,
        r.description,
        r.cents / 100,
        type,
        "✅ Approvato",
        r.cents / 100,
        null,
        null,
        null,
        r.unicodeId,
      ];
    }),
  );

  let mappedTransactions = 0;

  await checkProperty(
    Arbitrary.all({
      rows: Arbitrary.array(fuzzRowArb, { minLength: 1, maxLength: 12 }),
      cutoff: validDateArb,
      accountId: Arbitrary.schema(YnabAccountIdSchema),
    }),
    ({ rows, cutoff, accountId }) =>
      Effect.gen(function* () {
        const parsed = parseSatispayExport([BASE_HEADERS, ...rows]);
        if (parsed._tag !== "Export") return false;

        const classified = classifyMovements(parsed.satispayExport);
        if (classified.movements.length !== parsed.satispayExport.movements.length) return false;
        if (classified.totals._tag === "Exact") {
          const { inflowMilliunits, outflowMilliunits, netMilliunits } = classified.totals;
          if (
            !Number.isSafeInteger(inflowMilliunits) ||
            !Number.isSafeInteger(outflowMilliunits) ||
            !Number.isSafeInteger(netMilliunits)
          ) {
            return false;
          }
        }

        const prepared = prepareImport(parsed.satispayExport, calendarDate(cutoff));
        if (prepared.movements.length !== parsed.satispayExport.movements.length) return false;

        for (const item of prepared.movements) {
          if (item._tag !== "ImportCandidate" && item._tag !== "ProvisionalTransaction") continue;
          const cents =
            item._tag === "ImportCandidate" ? item.walletAmount : item.provisionalWalletAmount;
          if (!Number.isSafeInteger(cents) || cents === 0) return false;
          if (
            !Number.isSafeInteger(item.amountMilliunits) ||
            item.amountMilliunits !== cents * 10
          ) {
            return false;
          }

          const tx = yield* toYnabTransaction(item, accountId);
          mappedTransactions++;
          if (tx.accountId !== accountId) return false;
          if (calendarDate(tx.date) !== tx.date) return false;
          if (!Number.isSafeInteger(tx.amountMilliunits) || tx.amountMilliunits === 0) return false;
          if (tx.amountMilliunits % 10 !== 0) return false;
          if (tx.payee.length < 1 || tx.payee.length > 80) return false;
          if (!/^SPS:[0-9a-f]{32}$/.test(tx.importId)) return false;
          if (tx.approved !== false) return false;
          if (item._tag === "ProvisionalTransaction") {
            if (tx.cleared !== "uncleared" || tx.flagColor !== "orange") return false;
            if (!tx.memo || !tx.memo.startsWith("[Satispay review] ") || tx.memo.length > 500) {
              return false;
            }
          } else {
            if (tx.cleared !== "cleared" || tx.flagColor !== undefined) return false;
            if (tx.memo !== undefined && tx.memo.length > 200) return false;
          }
        }
        return true;
      }),
    { runs: 100, seed: 503 },
  );

  assert.ok(mappedTransactions > 0);
});
