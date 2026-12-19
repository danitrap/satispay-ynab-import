import { run } from "node:test";

// Deterministic pure-logic and contract test subset covering all targeted Stryker mutate modules.
// Uses node:test programmatic isolation: "none" (supported on Node 22+ and 24+) to avoid spawning
// one child process per file on every mutant, and aborts on the first failing test to fail fast.
const TEST_FILES = [
  "tests/domain.test.mjs",
  "tests/movement-classification.test.mjs",
  "tests/prepared-import.test.mjs",
  "tests/preview.test.mjs",
  "tests/ledger.test.mjs",
  "tests/satispay-export-reader.test.mjs",
  "tests/inspect-profile.test.mjs",
  "tests/import-identity.test.mjs",
  "tests/ynab-import.test.mjs",
  "tests/effect.test.mjs",
  "tests/external-contracts.test.mjs",
  "tests/import-handler.test.mjs",
  "tests/failure-contracts.test.mjs",
];

const ac = new AbortController();
let passed = 0;
let failed = false;

try {
  const stream = run({ files: TEST_FILES, isolation: "none", signal: ac.signal });
  for await (const event of stream) {
    if (event.type === "test:fail") {
      failed = true;
      ac.abort();
      break;
    }
    if (event.type === "test:pass") {
      passed += 1;
    }
  }
} catch {
  failed = true;
}

process.exit(failed || passed === 0 ? 1 : 0);
