// Adversarial poka-yoke contracts preventing drift in remote.example.json,
// plugins/omp/package.json test scripts, and .github/workflows/ci.yml.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "./remote.mjs";

const OMP_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(OMP_DIR, "../..");
const EXAMPLE_CONFIG_PATH = join(OMP_DIR, "remote.example.json");
const PACKAGE_JSON_PATH = join(OMP_DIR, "package.json");
const CI_WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/ci.yml");

const RETIRED_MARKERS = Object.freeze(["antigravity2api", "antigravity-acp"]);
const REQUIRED_ROUTER_TESTS = Object.freeze([
  "direct-guard.test.mjs",
  "dispatcher-tosban.test.mjs",
  "dispatcher.test.mjs",
  "effort.test.mjs",
]);

const BUN_TEST_VALUE_FLAGS = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--preload",
  "-r",
  "--cwd",
  "--reporter",
  "--reporter-outfile",
  "--rerun-each",
  "--max-concurrency",
  "--seed",
  "--coverage-dir",
  "--coverage-reporter",
  "--coverage-threshold",
]);

function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  for (const entry of Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
}

function collectKeyPathsAndStrings(value, prefix = "$", hits = []) {
  if (typeof value === "string") {
    hits.push({ path: prefix, value });
    return hits;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectKeyPathsAndStrings(item, `${prefix}[${index}]`, hits));
    return hits;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      const path = `${prefix}.${key}`;
      hits.push({ path, key });
      collectKeyPathsAndStrings(nested, path, hits);
    }
  }
  return hits;
}

function listTests(relativeDir) {
  const fullDir = relativeDir ? join(OMP_DIR, relativeDir) : OMP_DIR;
  return readdirSync(fullDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
    .map((entry) => (relativeDir ? `${relativeDir}/${entry.name}` : entry.name))
    .sort();
}

function stripInlineComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlScalar(raw) {
  const trimmed = stripInlineComment(raw).trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Extract GitHub Actions step records ({ name, workingDirectory, run }) from workflow YAML. */
function extractWorkflowSteps(yamlText) {
  const lines = yamlText.replace(/\r\n/g, "\n").split("\n");
  const steps = [];
  let i = 0;

  while (i < lines.length) {
    const stepMatch = lines[i].match(/^(\s*)-\s+(.*)$/);
    if (!stepMatch) {
      i++;
      continue;
    }
    const dashIndent = stepMatch[1].length;
    const step = { name: "", workingDirectory: "", run: "" };
    const blockLines = [{ indent: dashIndent + 2, text: stepMatch[2] }];
    i++;

    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === "" || /^\s*#/.test(line)) {
        blockLines.push({ indent: Infinity, text: line });
        i++;
        continue;
      }
      const indent = line.match(/^(\s*)/)[1].length;
      if (indent <= dashIndent) break;
      blockLines.push({ indent, text: line.slice(indent) });
      i++;
    }

    for (let idx = 0; idx < blockLines.length; idx++) {
      const entry = blockLines[idx];
      const kv = entry.text.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!kv) continue;
      const [, key, rest] = kv;
      if (key === "name") {
        step.name = unquoteYamlScalar(rest);
      } else if (key === "working-directory") {
        step.workingDirectory = unquoteYamlScalar(rest);
      } else if (key === "run") {
        const blockHeader = stripInlineComment(rest).trim();
        if (/^[|>][+-]?\d*$/.test(blockHeader)) {
          const folded = blockHeader.startsWith(">");
          const scalarLines = [];
          let baseIndent = null;
          while (idx + 1 < blockLines.length) {
            const next = blockLines[idx + 1];
            if (next.indent === Infinity) {
              scalarLines.push("");
              idx++;
              continue;
            }
            if (next.indent <= entry.indent) break;
            if (baseIndent === null) baseIndent = next.indent;
            const pad = " ".repeat(Math.max(0, next.indent - baseIndent));
            scalarLines.push(pad + next.text);
            idx++;
          }
          step.run = folded
            ? scalarLines.map((l) => l.trim()).filter(Boolean).join(" ")
            : scalarLines.join("\n").trim();
        } else {
          step.run = unquoteYamlScalar(rest);
        }
      }
    }

    if (step.run) steps.push(step);
  }
  return steps;
}

/** Tokenize one shell command string into segments split on &&, ||, ;, or newlines. */
function splitShellCommands(script) {
  const segments = [];
  for (const rawLine of script.replace(/\r\n/g, "\n").split("\n")) {
    const line = stripInlineComment(rawLine).trim();
    if (!line) continue;
    let current = [];
    let token = "";
    let quote = null;
    let escaped = false;
    const pushToken = () => {
      if (token.length > 0) {
        current.push(token);
        token = "";
      }
    };
    const pushSegment = () => {
      pushToken();
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    };

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (escaped) {
        token += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\" && quote !== "'") {
        escaped = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        else token += ch;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === ";" || (ch === "&" && line[i + 1] === "&") || (ch === "|" && line[i + 1] === "|")) {
        if (ch !== ";") i++;
        pushSegment();
        continue;
      }
      if (/\s/.test(ch)) {
        pushToken();
        continue;
      }
      token += ch;
    }
    pushSegment();
  }
  return segments;
}

function isBunExecutable(token) {
  const normalized = token.replace(/\\/g, "/");
  return normalized === "bun" || normalized === "bun.exe"
    || normalized.endsWith("/bun") || normalized.endsWith("/bun.exe");
}

function extractBunTestPatterns(commandScript, packageScripts = {}, depth = 0) {
  if (depth > 3) return [];
  const patterns = [];
  for (const tokens of splitShellCommands(commandScript)) {
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
    if (idx >= tokens.length || !isBunExecutable(tokens[idx])) continue;
    const sub = tokens[idx + 1];
    if (sub === "run" && tokens[idx + 2] && packageScripts[tokens[idx + 2]]) {
      patterns.push(...extractBunTestPatterns(packageScripts[tokens[idx + 2]], packageScripts, depth + 1));
      continue;
    }
    if (sub !== "test") continue;
    for (let argIdx = idx + 2; argIdx < tokens.length; argIdx++) {
      const arg = tokens[argIdx];
      if (arg === "--") {
        patterns.push(...tokens.slice(argIdx + 1));
        break;
      }
      if (arg.startsWith("-")) {
        const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
        if (!arg.includes("=") && BUN_TEST_VALUE_FLAGS.has(flagName)) argIdx++;
        continue;
      }
      patterns.push(arg);
    }
  }
  return patterns;
}

function normalizeRelPath(value) {
  return value.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+/g, "/").replace(/\/$/, "");
}

function globMatchesPath(pattern, filePath) {
  const normPattern = normalizeRelPath(pattern);
  const normFile = normalizeRelPath(filePath);
  if (!normPattern) return false;
  if (normPattern === "." || normPattern === normFile || normFile.startsWith(`${normPattern}/`)) {
    return true;
  }
  let regex = "^";
  for (let i = 0; i < normPattern.length; i++) {
    const ch = normPattern[i];
    if (ch === "*" && normPattern[i + 1] === "*") {
      if (normPattern[i + 2] === "/") {
        regex += "(?:.*/)?";
        i += 2;
      } else {
        regex += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  regex += "$";
  return new RegExp(regex).test(normFile);
}

function uncoveredTests(commandScript, expectedFiles, packageScripts = {}) {
  const patterns = extractBunTestPatterns(commandScript, packageScripts);
  if (patterns.length === 0) return [...expectedFiles];
  return expectedFiles.filter((file) => !patterns.some((pattern) => globMatchesPath(pattern, file)));
}

describe("Wave 1 poka-yoke: remote.example.json contract", () => {
  const rawText = readFileSync(EXAMPLE_CONFIG_PATH, "utf8");
  const rawJson = JSON.parse(rawText);

  test("raw remote.example.json contains no retired antigravity2api or antigravity-acp keys/values", () => {
    const loweredText = rawText.toLowerCase();
    for (const marker of RETIRED_MARKERS) {
      expect(loweredText).not.toContain(marker);
    }
    const findings = collectKeyPathsAndStrings(rawJson).filter((entry) => {
      const candidate = (entry.key ?? entry.value).toLowerCase();
      return RETIRED_MARKERS.some((marker) => candidate.includes(marker));
    });
    expect(findings).toEqual([]);
  });

  test("validateConfig accepts remote.example.json verbatim without mutating input", () => {
    const frozenInput = deepFreeze(structuredClone(rawJson));
    const normalized = validateConfig(frozenInput, OMP_DIR);

    expect(normalized).toMatchObject({
      version: 1,
      authDatabase: rawJson.authDatabase,
      modelsFile: rawJson.modelsFile,
      modelCache: rawJson.modelCache,
      discovery: rawJson.discovery,
      aliases: rawJson.aliases,
      passthroughProviders: rawJson.passthroughProviders,
      textDialectProviders: rawJson.textDialectProviders,
      headerTimeoutMs: rawJson.headerTimeoutMs,
      idleTimeoutMs: rawJson.idleTimeoutMs,
      maxRequestBytes: rawJson.maxRequestBytes,
      geminiWeb: rawJson.geminiWeb,
      geminiRemote: rawJson.geminiRemote,
    });
    expect(normalized.refreshMs).toBe(300000);
    expect(normalized.providerOrder).toEqual([]);
    expect(normalized.disabledProviders).toEqual([]);
    expect("antigravity2api" in normalized).toBe(false);
    expect("antigravity-acp" in normalized).toBe(false);
  });

  // Table-driven combinatorial matrix preventing lazy shortcuts (e.g., re-adding retired keys
  // to CONFIG_KEYS or mutating/breaking relative path resolution).
  const validationCases = [
    {
      name: "R1+R2: re-injecting top-level antigravity2api:false is rejected",
      mutate: (base) => ({ ...base, antigravity2api: false }),
      baseDir: OMP_DIR,
      expectError: /Unknown OMP configuration field: antigravity2api/,
    },
    {
      name: "R1+R2: re-injecting top-level antigravity2api:true is rejected",
      mutate: (base) => ({ ...base, antigravity2api: true }),
      baseDir: OMP_DIR,
      expectError: /Unknown OMP configuration field: antigravity2api/,
    },
    {
      name: "R1+R2: re-injecting top-level antigravity-acp is rejected",
      mutate: (base) => ({ ...base, "antigravity-acp": false }),
      baseDir: OMP_DIR,
      expectError: /Unknown OMP configuration field: antigravity-acp/,
    },
    {
      name: "R1+R2: smuggling retired key under geminiWeb is rejected",
      mutate: (base) => ({
        ...base,
        geminiWeb: { ...(base.geminiWeb ?? {}), antigravity2api: false },
      }),
      baseDir: OMP_DIR,
      expectError: /Unknown geminiWeb configuration field: antigravity2api/,
    },
    {
      name: "R1+R2: smuggling retired key under geminiRemote is rejected",
      mutate: (base) => ({
        ...base,
        geminiRemote: { ...(base.geminiRemote ?? {}), antigravity2api: false },
      }),
      baseDir: OMP_DIR,
      expectError: /Unknown geminiRemote configuration field: antigravity2api/,
    },
    {
      name: "R1+R3: relative paths derived from example resolve against provided base",
      mutate: (base) => ({
        ...base,
        authDatabase: "./state/agent.db",
        modelsFile: "./conf/models.yml",
        modelCache: "./state/models.db",
      }),
      baseDir: "/tmp/zproxy-example-base",
      expectResolved: {
        authDatabase: "/tmp/zproxy-example-base/state/agent.db",
        modelsFile: "/tmp/zproxy-example-base/conf/models.yml",
        modelCache: "/tmp/zproxy-example-base/state/models.db",
      },
    },
  ];

  for (const row of validationCases) {
    test(row.name, () => {
      // Strip retired keys from a copy only when testing adversarial re-injection so
      // each negative row isolates its exact failure mode independently of example drift.
      const cleanSeed = structuredClone(rawJson);
      for (const marker of RETIRED_MARKERS) delete cleanSeed[marker];
      const candidate = row.mutate(cleanSeed);
      if (row.expectError) {
        expect(() => validateConfig(candidate, row.baseDir)).toThrow(row.expectError);
      } else {
        const result = validateConfig(candidate, row.baseDir);
        expect(result).toMatchObject(row.expectResolved);
      }
    });
  }
});

describe("Wave 1 poka-yoke: package.json and CI test-runner coverage", () => {
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8"));
  const ciYaml = readFileSync(CI_WORKFLOW_PATH, "utf8");
  const ciSteps = extractWorkflowSteps(ciYaml);
  const ompCiSteps = ciSteps.filter(
    (step) =>
      normalizeRelPath(step.workingDirectory) === "plugins/omp" &&
      extractBunTestPatterns(step.run, pkg.scripts ?? {}).length > 0,
  );

  const routerTests = listTests("router");
  const rootTests = listTests("");
  const agyFixTests = listTests("agy-fix/tests");

  test("router test inventory on disk includes all baseline router suites", () => {
    for (const file of REQUIRED_ROUTER_TESTS) {
      expect(routerTests).toContain(`router/${file}`);
    }
    expect(rootTests).toContain("example-config.test.mjs");
    expect(agyFixTests.length).toBeGreaterThan(0);
  });

  test("command matcher rejects commented, partial, or misspelled router globs", () => {
    const matcherCases = [
      {
        cmd: "bin/bun test ./*.test.mjs ./agy-fix/tests/*.test.mjs ./router/dispatcher-tosban.test.mjs --timeout 30000",
        missingRouterCount: routerTests.length - 1,
      },
      {
        cmd: "# bin/bun test ./router/*.test.mjs\nbin/bun test ./*.test.mjs",
        missingRouterCount: routerTests.length,
      },
      {
        cmd: "bin/bun test ./routers/*.test.mjs",
        missingRouterCount: routerTests.length,
      },
      {
        cmd: "bin/bun test ./*.test.mjs ./agy-fix/tests/*.test.mjs ./router/*.test.mjs --timeout 30000",
        missingRouterCount: 0,
      },
      {
        cmd: "./bin/bun test router/direct-guard.test.mjs router/dispatcher-tosban.test.mjs router/dispatcher.test.mjs router/effort.test.mjs",
        missingRouterCount: routerTests.length - REQUIRED_ROUTER_TESTS.length,
      },
    ];
    for (const row of matcherCases) {
      expect(uncoveredTests(row.cmd, routerTests).length).toBe(row.missingRouterCount);
    }
  });

  const surfaceMatrix = [
    {
      surface: "plugins/omp/package.json scripts.test",
      getCommand: () => {
        expect(typeof pkg.scripts?.test).toBe("string");
        return pkg.scripts.test;
      },
    },
    {
      surface: ".github/workflows/ci.yml OMP test step",
      getCommand: () => {
        expect(ompCiSteps.length).toBe(3);
        return ompCiSteps.map((step) => step.run).join("\n");
      },
    },
  ];

  const suitePartitions = [
    { label: "router/*.test.mjs", files: routerTests },
    { label: "root *.test.mjs", files: rootTests },
    { label: "agy-fix/tests/*.test.mjs", files: agyFixTests },
  ];

  for (const entry of surfaceMatrix) {
    for (const partition of suitePartitions) {
      test(`${entry.surface} covers every committed ${partition.label}`, () => {
        const command = entry.getCommand();
        const missing = uncoveredTests(command, partition.files, pkg.scripts ?? {});
        expect(missing).toEqual([]);
      });
    }

    test(`${entry.surface} does not sweep vendored upstream tests into the suite`, () => {
      const patterns = extractBunTestPatterns(entry.getCommand(), pkg.scripts ?? {});
      expect(patterns.length).toBeGreaterThan(0);
      const matchesVendor = patterns.some((pattern) =>
        globMatchesPath(pattern, "vendor/omp/packages/ai/test/example.test.mjs"),
      );
      expect(matchesVendor).toBe(false);
    });
  }

  test("every OS job OMP test step in .github/workflows/ci.yml individually covers all suites without vendor sweep", () => {
    expect(ompCiSteps.length).toBe(3);
    for (const step of ompCiSteps) {
      for (const partition of suitePartitions) {
        expect(uncoveredTests(step.run, partition.files, pkg.scripts ?? {})).toEqual([]);
      }
      const patterns = extractBunTestPatterns(step.run, pkg.scripts ?? {});
      expect(patterns.length).toBeGreaterThan(0);
      expect(
        patterns.some((pattern) => globMatchesPath(pattern, "vendor/omp/packages/ai/test/example.test.mjs")),
      ).toBe(false);
    }
  });
});
