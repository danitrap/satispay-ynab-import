import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import strykerConfig from "../stryker.config.mjs";

export const CORE_MUTATE_MODULES = Object.freeze([...(strykerConfig.mutate ?? [])]);

const CORE_MUTATE_SET = new Set(CORE_MUTATE_MODULES);

export function selectCoreMutateFiles(changedFiles) {
  const seen = new Set();
  const selected = [];
  for (const raw of changedFiles) {
    const normalized = raw.trim().replace(/^\.\//, "");
    if (CORE_MUTATE_SET.has(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      selected.push(normalized);
    }
  }
  return selected;
}

export function getGitChangedFiles(baseRef, options = {}) {
  const trimmedBase = baseRef.trim();
  if (!trimmedBase || trimmedBase.startsWith("-")) {
    throw new Error(`Invalid git base ref: "${baseRef}"`);
  }
  const runGit =
    options.runGit ??
    ((args) =>
      execFileSync("git", args, {
        encoding: "utf8",
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
      }));
  let resolvedCommit;
  try {
    resolvedCommit = runGit(["rev-parse", "--verify", `${trimmedBase}^{commit}`]).trim();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Base ref "${trimmedBase}" is not a resolvable git commit: ${detail}`);
  }
  if (!resolvedCommit) {
    throw new Error(`Base ref "${trimmedBase}" did not resolve to a git commit`);
  }
  const diffRange = `${resolvedCommit}...HEAD`;
  const committed = runGit(["diff", "--name-only", "--diff-filter=ACMR", diffRange])
    .split(/\r?\n/)
    .filter(Boolean);
  const staged = runGit(["diff", "--cached", "--name-only", "--diff-filter=ACMR"])
    .split(/\r?\n/)
    .filter(Boolean);
  const workingTree = runGit(["diff", "--name-only", "--diff-filter=ACMR"])
    .split(/\r?\n/)
    .filter(Boolean);
  return [...committed, ...staged, ...workingTree];
}

export function parseMutateDiffArgs(argv, env = process.env) {
  let baseRef = env.MUTATE_BASE_REF?.trim() || "origin/main";
  let explicitFiles = null;
  let incremental = true;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const rawArg = argv[i];
    const eqIdx = rawArg.startsWith("--") ? rawArg.indexOf("=") : -1;
    const flag = eqIdx >= 0 ? rawArg.slice(0, eqIdx) : rawArg;
    const inlineValue = eqIdx >= 0 ? rawArg.slice(eqIdx + 1) : undefined;

    const readValue = () => {
      if (inlineValue !== undefined) {
        if (inlineValue.trim().length === 0) {
          throw new Error(`Missing value for ${flag}`);
        }
        return inlineValue.trim();
      }
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      const val = argv[i];
      if (val.startsWith("--") || val.trim().length === 0) {
        throw new Error(`Missing value for ${flag}`);
      }
      return val.trim();
    };

    if (flag === "--base") {
      baseRef = readValue();
      if (baseRef.startsWith("-")) {
        throw new Error(`Invalid base ref for --base: ${baseRef}`);
      }
    } else if (flag === "--files") {
      const parsed = readValue()
        .split(",")
        .map((file) => file.trim())
        .filter(Boolean);
      if (parsed.length === 0) {
        throw new Error("Missing value for --files");
      }
      explicitFiles = parsed;
    } else if (flag === "--no-incremental") {
      if (inlineValue !== undefined) {
        throw new Error(`Flag ${flag} does not accept a value`);
      }
      incremental = false;
    } else if (flag === "--dry-run") {
      if (inlineValue !== undefined) {
        throw new Error(`Flag ${flag} does not accept a value`);
      }
      dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${rawArg}`);
    }
  }

  return { baseRef, explicitFiles, incremental, dryRun };
}

export function buildStrykerArgs(targets, options = {}) {
  const args = ["--no-install", "stryker", "run", "-m", targets.join(",")];
  if (options.incremental !== false) {
    args.push("--incremental");
  }
  return args;
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  let opts;
  try {
    opts = parseMutateDiffArgs(process.argv.slice(2));
  } catch (err) {
    console.error(
      `Invalid mutate-diff arguments: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
  let rawFiles;
  try {
    rawFiles = opts.explicitFiles ?? getGitChangedFiles(opts.baseRef);
  } catch (err) {
    console.error(
      `Failed to compute git diff against base="${opts.baseRef}": ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
  const targets = selectCoreMutateFiles(rawFiles);

  if (targets.length === 0) {
    console.log(`No targeted pure-logic modules touched (base=${opts.baseRef}); skipping Stryker.`);
    process.exit(0);
  }

  const strykerArgs = buildStrykerArgs(targets, { incremental: opts.incremental });
  console.log(`Running Stryker on ${targets.length} targeted module(s): ${targets.join(", ")}`);
  if (opts.dryRun) {
    console.log(`Dry-run command: npx ${strykerArgs.join(" ")}`);
    process.exit(0);
  }

  const child = spawnSync("npx", strykerArgs, { stdio: "inherit" });
  process.exit(child.status ?? 1);
}
