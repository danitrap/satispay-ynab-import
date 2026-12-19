import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  buildStrykerArgs,
  CORE_MUTATE_MODULES,
  getGitChangedFiles,
  parseMutateDiffArgs,
  selectCoreMutateFiles,
} from "../scripts/mutate-diff.mjs";
import strykerConfig from "../stryker.config.mjs";

const HAS_GIT = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) {
      delete env[key];
    }
  }
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  return env;
}

test("selectCoreMutateFiles keeps only targeted pure-logic modules and excludes I/O, HTTP, main, and tests", () => {
  const selected = selectCoreMutateFiles([
    "src/main.ts",
    "src/http/controllers.ts",
    "src/http/auth.ts",
    "src/infrastructure/ynab-gateway.ts",
    "src/infrastructure/workbook-reader.ts",
    "src/domain/index.ts",
    "src/domain/satispay-movement.ts",
    "src/domain/primitives.ts",
    "./src/infrastructure/satispay-export-reader.ts",
    "src/domain/primitives.ts",
    "tests/domain.test.mjs",
    "README.md",
  ]);
  assert.deepEqual(selected, [
    "src/domain/primitives.ts",
    "src/infrastructure/satispay-export-reader.ts",
  ]);
  assert.equal(CORE_MUTATE_MODULES.length, 8);
  assert.deepEqual([...CORE_MUTATE_MODULES], strykerConfig.mutate);
});

test("getGitChangedFiles verifies baseRef and combines committed, staged, and unstaged diffs", () => {
  const calls = [];
  const fakeSha = "cba673b000000000000000000000000000000000";
  const files = getGitChangedFiles("origin/main", {
    runGit: (args) => {
      calls.push(args);
      if (args[0] === "rev-parse") return `${fakeSha}\n`;
      if (args.includes(`${fakeSha}...HEAD`)) return "src/domain/movement-classification.ts\n";
      if (args.includes("--cached")) return "src/domain/primitives.ts\n";
      return "src/application/ynab-transaction.ts\n";
    },
  });
  assert.deepEqual(calls, [
    ["rev-parse", "--verify", "origin/main^{commit}"],
    ["diff", "--name-only", "--diff-filter=ACMR", `${fakeSha}...HEAD`],
    ["diff", "--cached", "--name-only", "--diff-filter=ACMR"],
    ["diff", "--name-only", "--diff-filter=ACMR"],
  ]);
  assert.deepEqual(selectCoreMutateFiles(files), [
    "src/domain/movement-classification.ts",
    "src/domain/primitives.ts",
    "src/application/ynab-transaction.ts",
  ]);
});

test("getGitChangedFiles fails loudly when baseRef cannot be resolved instead of silently skipping", () => {
  assert.throws(
    () =>
      getGitChangedFiles("origin/does-not-exist", {
        runGit: () => {
          throw new Error("fatal: Needed a single revision");
        },
      }),
    /not a resolvable git commit/,
  );

  assert.throws(
    () =>
      getGitChangedFiles("origin/empty-sha", {
        runGit: () => "   \n",
      }),
    /did not resolve to a git commit/,
  );

  assert.throws(() => getGitChangedFiles("-bad-flag"), /Invalid git base ref/);
  assert.throws(() => getGitChangedFiles("   "), /Invalid git base ref/);
});

test(
  "detects committed, staged, and unstaged edits in a real git repo and resolves single-branch FETCH_HEAD",
  { skip: !HAS_GIT },
  () => {
    const root = mkdtempSync(join(tmpdir(), "mutate-diff-git-"));
    const upstream = join(root, "upstream");
    const clone = join(root, "clone");
    const gitEnv = cleanGitEnv();
    try {
      const git = (cwd, args) =>
        execFileSync(
          "git",
          ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
          {
            cwd,
            env: gitEnv,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );

      // Create an upstream repo on a single branch
      mkdirSync(join(upstream, "src", "domain"), { recursive: true });
      mkdirSync(join(upstream, "src", "application"), { recursive: true });
      git(upstream, ["init", "-b", "main"]);
      git(upstream, ["config", "user.email", "test@example.invalid"]);
      git(upstream, ["config", "user.name", "Test"]);
      writeFileSync(join(upstream, "src", "domain", "primitives.ts"), "export const a = 1;\n");
      writeFileSync(join(upstream, "src", "domain", "prepared-import.ts"), "export const b = 1;\n");
      writeFileSync(
        join(upstream, "src", "application", "ynab-transaction.ts"),
        "export const c = 1;\n",
      );
      git(upstream, ["add", "."]);
      git(upstream, ["commit", "-m", "init"]);
      const baseSha = git(upstream, ["rev-parse", "HEAD"]).trim();

      // Single-branch clone (mimics CI single-branch checkout without extra remote tracking branches)
      git(root, ["clone", "--single-branch", "--branch", "main", upstream, clone]);
      git(clone, ["config", "user.email", "test@example.invalid"]);
      git(clone, ["config", "user.name", "Test"]);

      // Commit one targeted file, stage a second, leave a third unstaged
      writeFileSync(join(clone, "src", "domain", "primitives.ts"), "export const a = 2;\n");
      git(clone, ["add", "src/domain/primitives.ts"]);
      git(clone, ["commit", "-m", "touch primitives"]);

      writeFileSync(join(clone, "src", "domain", "prepared-import.ts"), "export const b = 2;\n");
      git(clone, ["add", "src/domain/prepared-import.ts"]);

      writeFileSync(
        join(clone, "src", "application", "ynab-transaction.ts"),
        "export const c = 2;\n",
      );

      // Fetch exact base commit into FETCH_HEAD and verify FETCH_HEAD resolution works cleanly
      git(clone, ["fetch", "--no-tags", "origin", baseSha]);
      const changedFromFetchHead = selectCoreMutateFiles(
        getGitChangedFiles("FETCH_HEAD", { cwd: clone, env: gitEnv }),
      );
      assert.deepEqual(changedFromFetchHead, [
        "src/domain/primitives.ts",
        "src/domain/prepared-import.ts",
        "src/application/ynab-transaction.ts",
      ]);

      // Unresolvable base ref must throw in a real git repo
      assert.throws(
        () => getGitChangedFiles("nonexistent-base-ref-xyz", { cwd: clone, env: gitEnv }),
        /not a resolvable git commit/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("CLI exits non-zero on unresolvable --base ref and invalid flags", { skip: !HAS_GIT }, () => {
  const gitEnv = cleanGitEnv();
  const badRef = spawnSync(
    process.execPath,
    ["scripts/mutate-diff.mjs", "--base", "nonexistent-ref-xyz"],
    { encoding: "utf8", env: gitEnv },
  );
  assert.notEqual(badRef.status, 0);
  assert.match(badRef.stderr, /not a resolvable git commit/);

  const badFlag = spawnSync(process.execPath, ["scripts/mutate-diff.mjs", "--unknown-flag"], {
    encoding: "utf8",
    env: gitEnv,
  });
  assert.notEqual(badFlag.status, 0);
  assert.match(badFlag.stderr, /Unknown argument/);
});

test("CLI performs fast clean no-op when no targeted file is touched and supports --dry-run", () => {
  const gitEnv = cleanGitEnv();
  const noop = spawnSync(
    process.execPath,
    ["scripts/mutate-diff.mjs", "--files", "README.md,src/main.ts,tests/domain.test.mjs"],
    { encoding: "utf8", env: gitEnv },
  );
  assert.equal(noop.status, 0);
  assert.match(noop.stdout, /No targeted pure-logic modules touched.*skipping Stryker/);

  const dryRun = spawnSync(
    process.execPath,
    [
      "scripts/mutate-diff.mjs",
      "--files",
      "src/domain/primitives.ts,README.md",
      "--no-incremental",
      "--dry-run",
    ],
    { encoding: "utf8", env: gitEnv },
  );
  assert.equal(dryRun.status, 0);
  assert.match(
    dryRun.stdout,
    /Dry-run command: npx --no-install stryker run -m src\/domain\/primitives\.ts\b/,
  );
  assert.equal(dryRun.stdout.includes("--incremental"), false);
});

test("parseMutateDiffArgs and buildStrykerArgs handle valid and invalid flags", () => {
  assert.deepEqual(
    parseMutateDiffArgs(
      [
        "--base=main",
        "--files",
        "src/domain/primitives.ts,src/domain/prepared-import.ts",
        "--no-incremental",
        "--dry-run",
      ],
      {},
    ),
    {
      baseRef: "main",
      explicitFiles: ["src/domain/primitives.ts", "src/domain/prepared-import.ts"],
      incremental: false,
      dryRun: true,
    },
  );

  assert.deepEqual(parseMutateDiffArgs([], { MUTATE_BASE_REF: "FETCH_HEAD" }), {
    baseRef: "FETCH_HEAD",
    explicitFiles: null,
    incremental: true,
    dryRun: false,
  });

  assert.deepEqual(buildStrykerArgs(["src/domain/primitives.ts"], { incremental: true }), [
    "--no-install",
    "stryker",
    "run",
    "-m",
    "src/domain/primitives.ts",
    "--incremental",
  ]);
  assert.deepEqual(buildStrykerArgs(["src/domain/primitives.ts"], { incremental: false }), [
    "--no-install",
    "stryker",
    "run",
    "-m",
    "src/domain/primitives.ts",
  ]);

  assert.throws(() => parseMutateDiffArgs(["--unknown"]), /Unknown argument/);
  assert.throws(() => parseMutateDiffArgs(["positional"]), /Unknown argument/);
  assert.throws(() => parseMutateDiffArgs(["--base"]), /Missing value/);
  assert.throws(() => parseMutateDiffArgs(["--base="]), /Missing value/);
  assert.throws(() => parseMutateDiffArgs(["--base", "--dry-run"]), /Missing value/);
  assert.throws(() => parseMutateDiffArgs(["--base=-bad"]), /Invalid base ref/);
  assert.throws(() => parseMutateDiffArgs(["--files"]), /Missing value/);
  assert.throws(() => parseMutateDiffArgs(["--files=,"]), /Missing value/);
  assert.throws(() => parseMutateDiffArgs(["--no-incremental=true"]), /does not accept a value/);
  assert.throws(() => parseMutateDiffArgs(["--dry-run=1"]), /does not accept a value/);
});

test("stryker.config.mjs excludes secrets/generated dirs and enforces calibrated thresholds.break", () => {
  const ignored = new Set(strykerConfig.ignorePatterns ?? []);
  for (const pattern of [
    ".dev.vars",
    ".dev.vars.*",
    ".env*",
    ".wrangler",
    "dist",
    "vendor",
    "reports",
    ".stryker-tmp",
    ".DS_Store",
  ]) {
    assert.equal(ignored.has(pattern), true, `ignorePatterns must exclude ${pattern}`);
  }
  assert.equal(typeof strykerConfig.thresholds?.break, "number");
  assert.ok(strykerConfig.thresholds.break >= 75);
  assert.ok(strykerConfig.thresholds.break <= strykerConfig.thresholds.low);
});
