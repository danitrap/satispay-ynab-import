/** @type {import('@stryker-mutator/core').PartialStrykerOptions} */
export default {
  testRunner: "command",
  commandRunner: {
    command:
      "node --experimental-strip-types --test --test-isolation=none tests/domain.test.mjs tests/movement-classification.test.mjs tests/prepared-import.test.mjs tests/preview.test.mjs tests/ledger.test.mjs tests/satispay-export-reader.test.mjs tests/inspect-profile.test.mjs tests/import-identity.test.mjs tests/ynab-import.test.mjs tests/effect.test.mjs tests/external-contracts.test.mjs tests/import-handler.test.mjs tests/failure-contracts.test.mjs",
  },
  ignorePatterns: [
    ".dev.vars",
    ".dev.vars.*",
    ".env*",
    ".wrangler",
    "dist",
    "vendor",
    "reports",
    ".stryker-tmp",
    ".DS_Store",
  ],
  // Pure-logic and deterministic parsing/mapping modules only:
  // - src/domain/{primitives,movement-classification,prepared-import}.ts: money/date/ID parsing,
  //   movement classification, merchant refund-to-purchase matching, wallet balance check, cutoff.
  // - src/application/{ynab-transaction,preview,prepare-import}.ts: SPS: SHA-256 import identity,
  //   YNAB transaction mapping, review memo, dry-run preview formatting, prepared-import summary.
  // - src/infrastructure/{satispay-export-reader,build-prepared-import}.ts: Italian XLSX header,
  //   status/kind/date/amount parsing, sheet diagnostics, and candidate assembly.
  // Excludes pure I/O, network/YNAB fetch, Cloudflare rate limiting, HTTP layer, src/main.ts,
  // type-only/barrel modules (src/domain/index.ts, src/domain/satispay-movement.ts), and fixtures.
  mutate: [
    "src/domain/primitives.ts",
    "src/domain/movement-classification.ts",
    "src/domain/prepared-import.ts",
    "src/application/ynab-transaction.ts",
    "src/application/preview.ts",
    "src/application/prepare-import.ts",
    "src/infrastructure/satispay-export-reader.ts",
    "src/infrastructure/build-prepared-import.ts",
  ],
  coverageAnalysis: "off",
  reporters: ["progress-append-only", "clear-text", "json"],
  jsonReporter: {
    fileName: "reports/mutation/mutation.json",
  },
  incrementalFile: "reports/mutation/stryker-incremental.json",
  thresholds: {
    high: 85,
    low: 75,
    // Calibrated safely below the lowest single-module baseline (primitives.ts ~81.8%,
    // build-prepared-import.ts ~81.9%, full 8-module score ~88.4%) so diff-scoped CI runs
    // on any single module do not false-fail while still blocking real regressions.
    break: 75,
  },
  tempDirName: ".stryker-tmp",
  cleanTempDir: "always",
  timeoutMS: 10_000,
  concurrency: 4,
};
