/**
 * Rebuild tests/fixtures/contracts/satispay-export-golden.xlsx.
 *
 * Fully synthetic, anonymized Satispay XLSX export exercising the external
 * export boundary: Italian headers, Excel UTC datetimes, Italian decimal text,
 * wallet+Buoni Pasto+FlexBen splits, benefit-only rows, an approved matched
 * merchant refund, an unapproved merchant refund, an unresolved provisional
 * merchant refund, a rejected purchase, cashback, P2P, IBAN inflow, an empty
 * description/unnamed movement, and pre-cutoff historical rows.
 *
 *   node scripts/generate-contract-fixtures.mjs
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSatispayWorkbook } from "./xlsx-fixture-writer.mjs";

export const CONTRACT_CUTOFF = "2026-10-15";

export const CONTRACT_HEADERS = [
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
const REJECTED = "❌ Rifiutato";
const STORE = "🏬 a un Negozio";
const REFUND = "🔄 Rimborso";

function row(movement) {
  return {
    status: APPROVED,
    meal: null,
    flex: null,
    availability: null,
    ...movement,
  };
}

/** Newest first, matching a real Satispay export. */
export const CONTRACT_MOVEMENTS = [
  row({
    at: "2026-10-25T07:45:00.000Z",
    name: "-",
    description: "",
    amount: "-4,60",
    type: "Altro",
    availability: "-4,60",
    balance: "1.235,00",
    id: "ctr-no-name-no-memo",
  }),
  row({
    at: "2026-10-24T15:00:00.000Z",
    name: "Banca Contrattuale",
    description: "Bonifico mensile",
    amount: "+1.050,00",
    type: "🏦 Bonifico Bancario in Entrata",
    availability: "+1.050,00",
    balance: "1.239,60",
    id: "ctr-iban-in",
  }),
  row({
    at: "2026-10-23T09:30:00.000Z",
    name: "Palestra Contrattuale",
    description: "Solo FlexBen",
    amount: "-30,00",
    type: STORE,
    flex: "-30,00",
    balance: "189,60",
    id: "ctr-benefit-flex-only",
  }),
  row({
    at: "2026-10-22T20:15:00.000Z",
    name: "Contatto Contrattuale",
    description: "Quota cena",
    amount: "-12,50",
    type: "👤 a una Persona",
    availability: "-12,50",
    balance: "189,60",
    id: "ctr-p2p",
  }),
  row({
    at: "2026-10-21T10:00:00.000Z",
    name: "Satispay",
    description: "Premio punti",
    amount: "+2,50",
    type: "🎖️ Punti",
    availability: "+2,50",
    balance: "202,10",
    id: "ctr-cashback",
  }),
  row({
    at: "2026-10-20T16:45:00.000Z",
    name: "Libreria Contrattuale",
    description: "Rimborso ordine precedente",
    amount: "+18,00",
    type: REFUND,
    availability: "+18,00",
    balance: "199,60",
    id: "ctr-refund-provisional",
  }),
  row({
    at: "2026-10-19T14:20:00.000Z",
    name: "Negozio Rifiutato",
    description: "Tentativo rifiutato",
    amount: "-19,90",
    type: STORE,
    status: REJECTED,
    availability: "-19,90",
    balance: "181,60",
    id: "ctr-purchase-rejected",
  }),
  row({
    at: "2026-10-18T11:30:00.000Z",
    name: "Bistrot Contrattuale",
    description: "Rimborso pranzo approvato",
    amount: "+24,50",
    type: REFUND,
    availability: "+24,50",
    balance: "181,60",
    id: "ctr-refund-approved-matched",
  }),
  row({
    at: "2026-10-18T09:00:00.000Z",
    name: "Bistrot Contrattuale",
    description: "Rimborso rifiutato",
    amount: "+24,50",
    type: REFUND,
    status: REJECTED,
    availability: "+24,50",
    balance: "173,10",
    id: "ctr-refund-rejected",
  }),
  row({
    at: "2026-10-17T18:30:00.000Z",
    name: "Supermercato Contrattuale",
    description: "Spesa wallet e benefit",
    amount: "-45,00",
    type: STORE,
    availability: "-15,00",
    meal: "-20,00",
    flex: "-10,00",
    balance: "173,10",
    id: "ctr-purchase-triple-split",
  }),
  row({
    at: "2026-10-16T13:10:00.000Z",
    name: "Mensa Contrattuale",
    description: "Pasto solo buoni",
    amount: "-12,00",
    type: STORE,
    meal: "-12,00",
    balance: "188,10",
    id: "ctr-benefit-meal-only",
  }),
  row({
    at: "2026-10-15T00:05:00.000Z",
    name: "Forno Contrattuale",
    description: "Colazione",
    amount: "-3,40",
    type: STORE,
    availability: "-3,40",
    balance: "188,10",
    id: "ctr-purchase-cash",
  }),
  row({
    at: "2026-10-05T12:15:00.000Z",
    name: "Bistrot Contrattuale",
    description: "Pranzo con buoni",
    amount: "-24,50",
    type: STORE,
    availability: "-8,50",
    meal: "-16,00",
    balance: "191,50",
    id: "ctr-purchase-mixed-pre",
  }),
  row({
    at: "2026-10-01T08:00:00.000Z",
    name: "Banca Contrattuale",
    description: "Ricarica iniziale",
    amount: "+200,00",
    type: "🏦 Dalla Banca",
    availability: "+200,00",
    balance: "200,00",
    id: "ctr-topup-pre",
  }),
];

export function createContractSatispayWorkbook({
  headers = CONTRACT_HEADERS,
  movements = CONTRACT_MOVEMENTS,
} = {}) {
  return createSatispayWorkbook(headers, movements);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = fileURLToPath(
    new URL("../tests/fixtures/contracts/satispay-export-golden.xlsx", import.meta.url),
  );
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, createContractSatispayWorkbook());
}
