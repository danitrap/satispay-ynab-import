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
import { deflateRawSync, crc32 } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

function excelSerial(isoUtc) {
  const ms = Date.parse(isoUtc);
  if (!Number.isFinite(ms)) throw new Error(`Invalid instant ${isoUtc}`);
  return ms / 86_400_000 + 25_569;
}

function excelNumber(value) {
  const text = String(value);
  return Number(text) === value ? text : value.toPrecision(17);
}

function xmlText(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function columnName(index) {
  let name = "";
  let n = index + 1;
  while (n > 0) {
    n -= 1;
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26);
  }
  return name;
}

function inlineString(ref, value) {
  return `<c r="${ref}" t="inlineStr"><is><t>${xmlText(value)}</t></is></c>`;
}

function sheetXml(headers, movements) {
  const header = headers.map((name, index) => inlineString(`${columnName(index)}1`, name)).join("");
  const body = movements
    .map((movement, index) => {
      const excelRow = index + 2;
      const values = [
        `<c r="A${excelRow}" s="1"><v>${excelNumber(excelSerial(movement.at))}</v></c>`,
        movement.name,
        movement.description,
        movement.amount,
        movement.type,
        movement.status,
        movement.availability,
        movement.meal,
        movement.flex,
        movement.balance,
        movement.id,
      ];
      const xml = values
        .map((value, colIndex) => {
          if (value === null || value === undefined || value === "") return "";
          if (colIndex === 0) return value;
          return inlineString(`${columnName(colIndex)}${excelRow}`, value);
        })
        .join("");
      return `<row r="${excelRow}">${xml}</row>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">${header}</row>${body}</sheetData></worksheet>`;
}

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy hh:mm:ss"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>`;

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

const WORKBOOK_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Movimenti" sheetId="1" r:id="rId1"/></sheets></workbook>`;

const WORKBOOK_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;

function zip(files) {
  const time = 0;
  const date = 33; // 1980-01-01
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const data = Buffer.from(file.data);
    const name = Buffer.from(file.name);
    const compressed = deflateRawSync(data);
    const checksum = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const localRecord = Buffer.concat([local, name, compressed]);
    locals.push(localRecord);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));
    offset += localRecord.length;
  }
  const centralDir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, end]);
}

export function createContractSatispayWorkbook({
  headers = CONTRACT_HEADERS,
  movements = CONTRACT_MOVEMENTS,
} = {}) {
  return zip([
    { name: "[Content_Types].xml", data: CONTENT_TYPES_XML },
    { name: "_rels/.rels", data: ROOT_RELS_XML },
    { name: "xl/workbook.xml", data: WORKBOOK_XML },
    { name: "xl/_rels/workbook.xml.rels", data: WORKBOOK_RELS_XML },
    { name: "xl/styles.xml", data: STYLES_XML },
    { name: "xl/worksheets/sheet1.xml", data: sheetXml(headers, movements) },
  ]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = fileURLToPath(
    new URL("../tests/fixtures/contracts/satispay-export-golden.xlsx", import.meta.url),
  );
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, createContractSatispayWorkbook());
}
