/**
 * Rebuild tests/fixtures/satispay-realistic.xlsx.
 *
 * The workbook is a fully synthetic Satispay export: Italian columns, Excel
 * datetimes (UTC wall-clock, including times near midnight), Italian amount
 * text, emoji Tipo/Stato values, Buoni Pasto and FlexBen splits, one matched
 * refund, cashback, a rejected movement, and rows before 2026-10-01.
 * It contains no personal data.
 *
 *   node scripts/generate-satispay-fixture.mjs
 */
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createSatispayWorkbook } from "./xlsx-fixture-writer.mjs";

const HEADERS = [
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

const APPROVED = "✅ Approvato";
const STORE = "🏬 a un Negozio";

/** Newest first, matching a real export. Wallet balances follow the cash portion only. */
const MOVEMENTS = [
  row({
    at: "2026-10-11T07:07:07.000Z",
    name: "-",
    description: "Movimento senza nome",
    amount: "-3,00",
    type: "Altro",
    availability: "-3,00",
    balance: "1.344,56",
    id: "syn-unknown",
  }),
  row({
    at: "2026-10-10T15:00:00.000Z",
    name: "Banca Sintetica",
    description: "Bonifico in entrata",
    amount: "+1.234,56",
    type: "🏦 Bonifico Bancario in Entrata",
    availability: "+1.234,56",
    balance: "1.347,56",
    id: "syn-iban",
  }),
  row({
    at: "2026-10-09T00:30:00.000Z",
    name: "Chiosco Sintetico",
    description: "Giornale",
    amount: "-1,10",
    type: STORE,
    availability: "-1,10",
    balance: "113,00",
    id: "syn-morning-edge",
  }),
  row({
    at: "2026-10-08T10:15:00.000Z",
    name: "Negozio Rifiutato",
    description: "Pagamento non riuscito",
    amount: "-9,99",
    type: STORE,
    status: "❌ Rifiutato",
    availability: "-9,99",
    balance: "114,10",
    id: "syn-rejected",
  }),
  row({
    at: "2026-10-07T16:05:45.000Z",
    name: "Caffè Sintetico",
    description: "Rimborso pranzo",
    amount: "+20,23",
    type: "🔄 Rimborso",
    // Reported Disponibilità includes the meal-voucher portion. The balance column does not.
    availability: "+20,23",
    balance: "124,09",
    id: "syn-refund-cafe",
  }),
  row({
    at: "2026-10-06T19:40:00.000Z",
    name: "Persona Sintetica",
    description: "Compleanno",
    amount: "-15,00",
    type: "👤 a una Persona",
    availability: "-15,00",
    balance: "119,86",
    id: "syn-p2p",
  }),
  row({
    at: "2026-10-05T08:00:01.000Z",
    name: "Satispay",
    description: "Accredito punti",
    amount: "+3,39",
    type: "🎖️ Punti",
    availability: "+3,39",
    balance: "134,86",
    id: "syn-cashback",
  }),
  row({
    at: "2026-10-04T11:22:30.000Z",
    name: "Market Misto",
    description: "Spesa mista",
    amount: "-30,00",
    type: STORE,
    availability: "-10,00",
    meal: "-12,00",
    flex: "-8,00",
    balance: "131,47",
    id: "syn-mixed",
  }),
  row({
    at: "2026-10-03T18:20:04.000Z",
    name: "Palestra Sintetica",
    description: "Abbonamento FlexBen",
    amount: "-25,00",
    type: STORE,
    flex: "-25,00",
    balance: "141,47",
    id: "syn-flex-only",
  }),
  row({
    at: "2026-10-02T12:10:00.000Z",
    name: "Trattoria Sintetica",
    description: "Pasto solo buoni",
    amount: "-8,00",
    type: STORE,
    meal: "-8,00",
    balance: "141,47",
    id: "syn-meal-only",
  }),
  row({
    at: "2026-10-01T00:05:00.000Z",
    name: "Panificio Sintetico",
    description: "Cornetto",
    amount: "-1,80",
    type: STORE,
    availability: "-1,80",
    balance: "141,47",
    id: "syn-after-midnight",
  }),
  row({
    at: "2026-09-30T23:50:00.000Z",
    name: "Edicola Sintetica",
    description: "Rivista",
    amount: "-2,5",
    type: STORE,
    availability: "-2,5",
    balance: "143,27",
    id: "syn-late-september",
  }),
  row({
    at: "2026-09-20T13:45:12.000Z",
    name: "Caffè Sintetico",
    description: "Pranzo con buoni pasto",
    amount: "-20,23",
    type: STORE,
    availability: "-4,23",
    meal: "-16,00",
    balance: "145,77",
    id: "syn-purchase-cafe",
  }),
  row({
    at: "2026-09-15T09:00:00.000Z",
    name: "Banca Sintetica",
    description: "Ricarica precedente",
    amount: "+150,00",
    type: "🏦 Dalla Banca",
    availability: "+150,00",
    balance: "150,00",
    id: "syn-cutoff-topup",
  }),
];

function row(movement) {
  return {
    status: APPROVED,
    meal: null,
    flex: null,
    availability: null,
    ...movement,
  };
}

export function createRealisticWorkbook() {
  return createSatispayWorkbook(HEADERS, MOVEMENTS);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = new URL("../tests/fixtures/satispay-realistic.xlsx", import.meta.url);
  writeFileSync(target, createRealisticWorkbook());
}
