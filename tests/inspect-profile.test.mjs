import { test } from "node:test";
import { strict as assert } from "node:assert";
import { summarizeSheet } from "../src/infrastructure/satispay-export-reader.ts";
import { WorksheetInputError } from "../src/infrastructure/worksheet-input.ts";

const columns = [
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
  "ID (Comunicalo all'Assistenza Clienti in caso di problemi)",
];
const rows = [
  columns,
  ["2026-10-16", "Bar A", "Pranzo", -12.5, "Pagamento", "Completato", -2.5, -10, 0, 30, "txn-1"],
  ["2026-10-17", "Persona B", "Ricarica", 50, "Ricarica", "Completato", 50, 0, 0, 80, "txn-2"],
  ["2026-10-18", "Bar A", "Pranzo", -12.5, "Pagamento", "Completato", -2.5, -10, 0, 67.5, "txn-3"],
  ["2026-10-19", "Altro", "", 0, "Pagamento", "In attesa", 0, 0, 0, 67.5, "txn-1"],
];
test("summarizes Satispay types, statuses, funding and identifier quality", () => {
  const s = summarizeSheet(rows);
  assert.equal(s.rowCount, 4);
  assert.equal(s.analysis.types.counts.find((x) => x.value === "Pagamento").count, 3);
  assert.equal(s.analysis.statuses.counts.find((x) => x.value === "In attesa").count, 1);
  assert.equal(s.analysis.identifiers.present, 4);
  assert.equal(s.analysis.identifiers.distinct, 3);
  assert.equal(s.analysis.identifiers.duplicateRows, 1);
  assert.equal(s.analysis.monetaryColumns.Importo.negative, 2);
  assert.equal(s.analysis.monetaryColumns["Buoni Pasto"].negative, 2);
  assert.equal(s.analysis.monetaryColumns["Disponibilità"].positive, 1);
  assert.equal(JSON.stringify(s).includes("Bar A"), false);
  assert.equal(JSON.stringify(s).includes("txn-1"), false);
  assert.equal(JSON.stringify(s).includes("67.50"), false);
});
test("correctly recognizes localized European monetary amounts", () => {
  const s = summarizeSheet([
    ["Disponibilità", "Importo"],
    ["€ 1.234,56", "-9,90"],
    ["0", "(12,50)"],
    ["", "err"],
  ]);
  assert.equal(s.analysis.monetaryColumns.Importo.negative, 2);
  assert.equal(s.analysis.monetaryColumns.Importo.unparseable, 1);
  assert.equal(s.analysis.monetaryColumns["Disponibilità"].positive, 1);
});
test("reports numeric Excel identifiers as an identity risk", () => {
  const s = summarizeSheet([
    ["Tipo", "ID"],
    ["Pagamento", 12345],
    ["Pagamento", 12345],
    ["Ricarica", null],
  ]);
  assert.equal(s.analysis.identifiers.numericCells, 2);
  assert.equal(s.analysis.identifiers.missing, 1);
  assert.equal(s.analysis.identifiers.duplicateRows, 1);
});

test("summarizeSheet reports full amountStats, dateCellTypes, category caps, sorting, and error guards", () => {
  assert.throws(
    () => summarizeSheet([[], [null, "   "]]),
    (error) => error instanceof WorksheetInputError && error.reason === "EmptyWorksheet",
  );
  assert.throws(
    () => summarizeSheet([["OnlyOne"]]),
    (error) => error instanceof WorksheetInputError && error.reason === "InsufficientColumns",
  );

  // Leading empty row skipped, padded/case-insensitive column headers, null header fallback
  const exact80 = "A".repeat(80);
  const over80 = "B".repeat(81);
  const s = summarizeSheet([
    [null, ""],
    ["  tipo ", " STATO ", " Data ", " Importo ", null, " ID "],
    ["  Pagamento  ", "Approvato", new Date("2026-10-16T00:00:00Z"), 10, "x", "  id-1  "],
    ["Pagamento", "Approvato", 45000, "-5,50", "x", "id-1"],
    ["Ricarica", null, "2026-10-17", 0, "x", "id-2"],
    [exact80, "   ", null, new Date("2026-10-18T00:00:00Z"), "x", "id-3"],
    [over80, "In attesa", "", true, "x", ""],
    ["", "In attesa", "   ", "   ", "x", null],
  ]);

  assert.deepEqual(s.columns, ["  tipo ", " STATO ", " Data ", " Importo ", "Column 5", " ID "]);
  assert.equal(s.rowCount, 6);
  // Sorted descending by count, whitespace trimmed, exact 80 kept, >80 collapsed, blanks as "(vuoto)"
  assert.equal(s.analysis.types.counts[0].value, "Pagamento");
  assert.equal(s.analysis.types.counts[0].count, 2);
  assert.ok(s.analysis.types.counts.some((entry) => entry.value === exact80 && entry.count === 1));
  assert.ok(
    s.analysis.types.counts.some((entry) => entry.value === "(valore lungo)" && entry.count === 1),
  );
  assert.ok(
    s.analysis.types.counts.some((entry) => entry.value === "(vuoto)" && entry.count === 1),
  );
  assert.equal(s.analysis.statuses.counts[0].value, "Approvato");
  assert.ok(
    s.analysis.statuses.counts.some((entry) => entry.value === "(vuoto)" && entry.count === 2),
  );

  assert.deepEqual(s.analysis.identifiers, {
    columnFound: true,
    present: 4,
    missing: 2,
    distinct: 3,
    duplicateRows: 1,
    numericCells: 0,
  });
  assert.deepEqual(s.analysis.dateCellTypes, {
    date: 1,
    number: 1,
    text: 3,
    empty: 3,
  });
  assert.deepEqual(Object.keys(s.analysis.monetaryColumns), ["Importo"]);
  assert.deepEqual(s.analysis.monetaryColumns.Importo, {
    populated: 5,
    positive: 1,
    negative: 1,
    zero: 1,
    unparseable: 2,
    numberCells: 2,
    textCells: 1,
  });

  // Missing Tipo, Stato, ID, and Data columns return null / empty diagnostics cleanly
  const minimal = summarizeSheet([
    ["Nome", "Descrizione"],
    ["Shop", "Coffee"],
  ]);
  assert.equal(minimal.analysis.types, null);
  assert.equal(minimal.analysis.statuses, null);
  assert.deepEqual(minimal.analysis.identifiers, {
    columnFound: false,
    present: 0,
    missing: 1,
    distinct: 0,
    duplicateRows: 0,
    numericCells: 0,
  });
  assert.deepEqual(minimal.analysis.monetaryColumns, {});

  // ID at column index 0 works and >30 distinct categories hides counts (30 exact stays visible)
  const thirtyRows = [
    ["ID", "Tipo"],
    ...Array.from({ length: 30 }, (_, i) => [`id-${i}`, `type-${i}`]),
  ];
  const atCap = summarizeSheet(thirtyRows);
  assert.equal(atCap.analysis.identifiers.columnFound, true);
  assert.equal(atCap.analysis.identifiers.present, 30);
  assert.equal(atCap.analysis.types.uniqueValues, 30);
  assert.equal(atCap.analysis.types.counts.length, 30);
  assert.equal("warning" in atCap.analysis.types, false);

  const overCap = summarizeSheet([...thirtyRows, ["id-30", "type-30"]]);
  assert.equal(overCap.analysis.types.uniqueValues, 31);
  assert.deepEqual(overCap.analysis.types.counts, []);
  assert.equal(overCap.analysis.types.warning, "Too many distinct values; categories hidden");
});
