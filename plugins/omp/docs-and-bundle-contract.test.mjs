// Adversarial poka-yoke contract tests keeping docs, CLI/protocol defaults,
// and the AppImage bundle whitelist synchronized with source-of-truth code.

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const OMP_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(OMP_DIR, "..", "..");

function readRepoFile(relPath) {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

/** Extract one `## ` Markdown section by heading prefix so sibling sections cannot mask drift. */
function extractH2Section(markdown, headingPrefix) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(`## ${headingPrefix}`));
  if (start === -1) throw new Error(`Missing markdown section: ## ${headingPrefix}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith("## ")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

/** Parse authoritative default tunnel limits from src/ZProxy/Options.fs. */
function parseOptionsDefaults(source) {
  const blockMatch = /let\s+defaults\s*=\s*\{([\s\S]*?)\}/m.exec(source);
  if (!blockMatch) throw new Error("Could not locate `let defaults = { ... }` in Options.fs");
  const block = blockMatch[1];
  const readIntExpr = (field) => {
    const m = new RegExp(`\\b${field}\\s*=\\s*([0-9]+(?:\\s*\\*\\s*[0-9]+)?)`).exec(block);
    if (!m) throw new Error(`Missing default field ${field} in Options.fs`);
    return m[1]
      .split("*")
      .map((part) => Number(part.trim()))
      .reduce((acc, n) => acc * n, 1);
  };
  return {
    UploadWindowLog: readIntExpr("UploadWindowLog"),
    DownloadWindowLog: readIntExpr("DownloadWindowLog"),
    MaxStreams: readIntExpr("MaxStreams"),
    StreamWindowBytes: readIntExpr("StreamWindowBytes"),
  };
}

/** Parse authoritative recipe/compat schema and decoder version from OmpMetadata.fs. */
function parseFSharpMetadataContract(source) {
  const versionMatch = /result\.Decoder\s*<>\s*"([^"]+)"\s*\|\|\s*result\.Version\s*<>\s*(\d+)/.exec(source);
  if (!versionMatch) throw new Error("Could not parse decoder/version guard in OmpMetadata.fs");

  const recipeMatch = /let\s+keys\s*=\s*\[\s*([^\]]+)\s*\]/.exec(source);
  if (!recipeMatch) throw new Error("Could not parse recipe keys in OmpMetadata.fs");
  const recipeKeys = [...recipeMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);

  const flagsMatch = /let\s+flags\s*=\s*\[([\s\S]*?)\]/.exec(source);
  const extraCompatMatch = /fields\s+\[\]\s+\(flags\s*@\s*\[([\s\S]*?)\]\)\s+compat/.exec(source);
  if (!flagsMatch || !extraCompatMatch) {
    throw new Error("Could not parse compat keys in OmpMetadata.fs");
  }
  const compatKeys = [
    ...[...flagsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]),
    ...[...extraCompatMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]),
  ];

  return {
    decoder: versionMatch[1],
    version: Number(versionMatch[2]),
    recipeKeys,
    compatKeys,
  };
}

/** Parse JS recipe/compat key sets from plugins/omp/contract.mjs. */
function parseJsContract(source) {
  const recipeMatch = /const\s+RECIPE_KEYS\s*=\s*new\s+Set\(\[([^\]]+)\]\)/.exec(source);
  const boolCompatMatch = /const\s+BOOLEAN_COMPAT\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/.exec(source);
  const compatMatch = /const\s+COMPAT_KEYS\s*=\s*new\s+Set\(\[\s*\.\.\.BOOLEAN_COMPAT\s*,([\s\S]*?)\]\)/.exec(source);
  if (!recipeMatch || !boolCompatMatch || !compatMatch) {
    throw new Error("Could not parse RECIPE_KEYS / COMPAT_KEYS in contract.mjs");
  }
  const extractStrings = (text) => [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  return {
    recipeKeys: extractStrings(recipeMatch[1]),
    compatKeys: [...extractStrings(boolCompatMatch[1]), ...extractStrings(compatMatch[1])],
  };
}

/** Parse private routing status socket bounds from Omp.fs and remote.mjs. */
function parseStatusSocketContract(ompFs, remoteMjs) {
  const fsharpRouteMatch = /worker\.SendAsync\("GET",\s*"(\/[^"]+)"/.exec(ompFs);
  const fsharpLimitMatch = /if\s+total\s*>\s*(\d+)\s+then/.exec(ompFs);
  const publicLimitMatch = /statusSummary\s*\(\s*limit\s*=\s*(\d+)\s*\)/.exec(remoteMjs);
  if (!fsharpRouteMatch || !fsharpLimitMatch || !publicLimitMatch) {
    throw new Error("Could not parse status socket routes or byte limits from Omp.fs / remote.mjs");
  }
  return {
    fsharpRoute: fsharpRouteMatch[1],
    fsharpLimitKiB: Number(fsharpLimitMatch[1]) / 1024,
    publicLimitKiB: Number(publicLimitMatch[1]) / 1024,
    remoteHasStatus: remoteMjs.includes('url.pathname === "/status"'),
    remoteHasAdminStatus: remoteMjs.includes('url.pathname === "/admin-status"'),
  };
}

const EXCLUDED_TOP_DIRS = new Set(["node_modules", "vendor", "forge", "bin", "plugins"]);

function walkProductionMjs(rootDir, currentDir = rootDir, out = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name);
    const rel = relative(rootDir, fullPath).replaceAll("\\", "/");
    const top = rel.split("/")[0];
    if (currentDir === rootDir && EXCLUDED_TOP_DIRS.has(top)) continue;
    if (entry.name === ".git" || entry.name === "__pycache__" || entry.name === ".cache") continue;
    if (entry.isDirectory()) {
      walkProductionMjs(rootDir, fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith(".mjs") && !entry.name.endsWith(".test.mjs")) {
      out.push(rel);
    }
  }
  return out;
}

/** Extract relative static & dynamic ESM import specifiers from source text (comments stripped). */
function extractRelativeImportSpecifiers(source) {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
  const specifiers = new Set();
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']/g,
    /\bimport\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of stripped.matchAll(re)) {
      const clean = match[1].split(/[?#]/, 1)[0];
      if (clean) specifiers.add(clean);
    }
  }
  return [...specifiers];
}

/** Extract all local relative markdown links `[text](href)` (skipping URLs and pure anchors). */
function extractRelativeMarkdownLinks(markdown) {
  const links = [];
  for (const match of markdown.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const raw = match[1].trim();
    if (/^(?:https?:|mailto:|#)/i.test(raw)) continue;
    const target = raw.split("#", 1)[0].trim();
    if (target) links.push({ raw, target });
  }
  return links;
}

// Shared source-of-truth snapshots loaded once for table-driven assertions.
const OPTIONS_DEFAULTS = parseOptionsDefaults(readRepoFile("src/ZProxy/Options.fs"));
const FS_META = parseFSharpMetadataContract(readRepoFile("src/ZProxy/OmpMetadata.fs"));
const JS_META = parseJsContract(readRepoFile("plugins/omp/contract.mjs"));
const SOCKET_META = parseStatusSocketContract(
  readRepoFile("src/ZProxy/Omp.fs"),
  readRepoFile("plugins/omp/remote.mjs"),
);
const README = readRepoFile("README.md");
const PROTOCOL = readRepoFile("docs/PROTOCOL.md");
const AGENTS = readRepoFile("AGENTS.md");
const OMP_PARITY = readRepoFile("docs/OMP_PARITY.md");
const PACKAGING_README = readRepoFile("packaging/README.md");
const PACKAGING_NOTICE = readRepoFile("packaging/NOTICE.md");
const PACKAGE_JSON = JSON.parse(readRepoFile("plugins/omp/package.json"));

describe("Wave 5 contract: CLI defaults & budget parity (README.md vs Options.fs)", () => {
  const cliSection = extractH2Section(README, "CLI 与资源边界");
  const defaultBudgetMiB = (OPTIONS_DEFAULTS.MaxStreams * OPTIONS_DEFAULTS.StreamWindowBytes) / (1024 * 1024);
  const streamWindowKiB = OPTIONS_DEFAULTS.StreamWindowBytes / 1024;

  // Parameterized table tying every negotiated CLI default in Options.fs directly to README.md.
  const cliDefaultTable = [
    { flag: "--upload-window-log", expected: OPTIONS_DEFAULTS.UploadWindowLog },
    { flag: "--download-window-log", expected: OPTIONS_DEFAULTS.DownloadWindowLog },
    { flag: "--max-streams", expected: OPTIONS_DEFAULTS.MaxStreams },
    { flag: "--stream-window-bytes", expected: OPTIONS_DEFAULTS.StreamWindowBytes },
  ];

  test.each(cliDefaultTable)("README CLI table matches Options.defaults for $flag ($expected)", ({ flag, expected }) => {
    const rowPattern = new RegExp(`^\\|\\s*\`${flag}\`\\s*\\|\\s*\`(\\d+)\`\\s*\\|`, "m");
    const match = rowPattern.exec(cliSection);
    expect(match).not.toBeNull();
    expect(Number(match[1])).toBe(expected);
  });

  test("README derives the default session body budget from MaxStreams × StreamWindowBytes and drops stale 16 / 4 MiB figures", () => {
    expect(OPTIONS_DEFAULTS.MaxStreams).toBe(256);
    expect(defaultBudgetMiB).toBe(64);

    // Reject stale drift explicitly.
    expect(README).not.toMatch(/\|\s*`--max-streams`\s*\|\s*`16`\s*\|/);
    expect(README).not.toContain("16 × 256 KiB = 4 MiB");
    expect(cliSection).not.toMatch(/默认\s*`?16\s*[×x*]\s*256\s*KiB/i);

    // Require the real formula derived from Options.fs.
    const expectedFormula = new RegExp(
      `${OPTIONS_DEFAULTS.MaxStreams}\\s*[×x*]\\s*${streamWindowKiB}\\s*KiB\\s*=\\s*${defaultBudgetMiB}\\s*MiB`,
    );
    expect(cliSection).toMatch(expectedFormula);
  });

  test("README removes retired '选配 AG codec' wording and lists self-maintained lib/features/local directories", () => {
    expect(README).not.toContain("选配 AG codec");
    for (const dir of ["plugins/omp/lib", "plugins/omp/features", "plugins/omp/local"]) {
      expect(README).toContain(dir);
    }
  });
});

describe("Wave 5 contract: protocol parity (docs/PROTOCOL.md vs OmpMetadata.fs & contract.mjs)", () => {
  const section6 = extractH2Section(PROTOCOL, "6. ");
  const section7 = extractH2Section(PROTOCOL, "7. ");
  const section9 = extractH2Section(PROTOCOL, "9. ");
  const section10 = extractH2Section(PROTOCOL, "10. ");

  test("F# OmpMetadata.fs and JS contract.mjs agree on recipe & compat key sets", () => {
    expect(FS_META.decoder).toBe("omp-response");
    expect(FS_META.version).toBe(2);
    expect([...FS_META.recipeKeys].sort()).toEqual([...JS_META.recipeKeys].sort());
    expect([...FS_META.compatKeys].sort()).toEqual([...JS_META.compatKeys].sort());
    expect(FS_META.recipeKeys).toHaveLength(6);
    expect(FS_META.compatKeys).toHaveLength(10);
  });

  test("PROTOCOL.md Section 6 and Section 9 both agree with OmpMetadata.fs (Version=2, 6 recipe fields, 10 compat options)", () => {
    // Reject the exact historical Version=1 / 8-field drift inside Section 6 itself.
    expect(section6).not.toMatch(/Decoder="omp-response"[^。\n]*Version=1\b/);
    expect(section6).not.toContain("八个字段");
    expect(section6).not.toContain("八个已知选项");
    expect(section6).not.toMatch(/\bcontextWindow\b/);
    expect(section6).not.toMatch(/\bmaxTokens\b/);

    // Assert Section 6 affirmatively records the v2 6-field / 9-compat contract.
    expect(section6).toMatch(
      new RegExp(`Decoder="${FS_META.decoder}"[^。\\n]*Version=${FS_META.version}\\b`),
    );
    for (const field of FS_META.recipeKeys) {
      expect(section6).toContain(field);
    }
    expect(section6).toMatch(/(?:六个|6\s*个)字段/);
    expect(section6).toMatch(/(?:十个|10\s*个)已知选项/);

    // Section 9 must stay consistent with Section 6 on omp-response v2.
    expect(section9).toContain(`\`${FS_META.decoder}\` v${FS_META.version}`);
  });

  test("PROTOCOL.md Section 7 session body budget matches Options.defaults (64 MiB, never '默认 4 MiB')", () => {
    const budgetMiB = (OPTIONS_DEFAULTS.MaxStreams * OPTIONS_DEFAULTS.StreamWindowBytes) / (1024 * 1024);
    expect(section7).not.toContain("默认 4 MiB");

    const rowMatch = /^\|\s*每会话每接收方向正文总预算\s*\|\s*([^|\n]+)\|/m.exec(section7);
    expect(rowMatch).not.toBeNull();
    expect(rowMatch[1]).toContain(`默认 ${budgetMiB} MiB`);
  });

  test("PROTOCOL.md Section 10 documents both /status (64 KiB) and /admin-status (512 KiB) matching Omp.fs & remote.mjs", () => {
    expect(SOCKET_META.remoteHasStatus).toBe(true);
    expect(SOCKET_META.remoteHasAdminStatus).toBe(true);
    expect(SOCKET_META.fsharpRoute).toBe("/admin-status");
    expect(SOCKET_META.publicLimitKiB).toBe(64);
    expect(SOCKET_META.fsharpLimitKiB).toBe(512);

    expect(section10).toContain("/status");
    expect(section10).toContain(`${SOCKET_META.publicLimitKiB} KiB`);
    expect(section10).toContain(SOCKET_META.fsharpRoute);
    expect(section10).toContain(`${SOCKET_META.fsharpLimitKiB} KiB`);
    // Reject the outdated claim that the private Unix socket only exposes GET /status.
    expect(section10).not.toContain("管理端的 `GET /status`（OMP 私有 Unix socket）只接受 `GET`");
  });
});

describe("Wave 5 contract: docs/OMP_PARITY.md and AGENTS.md consistency", () => {
  const parityLimitsSection = extractH2Section(OMP_PARITY, "凭据边界、资源上限与可验证事项");
  const agentsResponsibilities = extractH2Section(AGENTS, "Code responsibilities");
  const agentsVerification = extractH2Section(AGENTS, "Verification");

  // Compact witness table covering both positive presence and negative drift bans.
  const docParityCases = [
    {
      name: "OMP_PARITY drops stale 4-way local concurrency cap",
      text: OMP_PARITY,
      mustContain: ["plugins/omp/lib"],
      mustNotContain: ["最多同时 4 路"],
    },
    {
      name: "OMP_PARITY recipe boundary drops retired '模型容量' field",
      text: parityLimitsSection,
      mustContain: ["contract.mjs", "OmpMetadata.fs"],
      mustNotContain: ["模型容量"],
    },
    {
      name: "AGENTS.md Code responsibilities documents OmpForge and modular plugins/omp layout",
      text: agentsResponsibilities,
      mustContain: ["`OmpForge`", "`lib/`", "`shim/`", "`features/`", "`local/`", "`router/`", "`agy-fix/`"],
      mustNotContain: [],
    },
    {
      name: "README.md documents HTTPS http/1.1 ALPN tunnel, --uuid-file, dual-arch macOS + win-x64 bundles, and cross-platform libzstd",
      text: README,
      mustContain: [
        "http/1.1",
        "--uuid-file",
        "--extra-target osx-x64",
        "build-client-bundle.py",
        "smoke-client-bundle.py",
        "libzstd.1.dylib",
        "libzstd.dll",
      ],
      mustNotContain: ["通过权限受限的 Unix socket 与 F# 通信"],
    },
    {
      name: "PROTOCOL.md documents cross-platform IPC (POSIX Unix socket + Windows capability-token loopback) and cross-platform Zstd",
      text: PROTOCOL,
      mustContain: ["X-Zproxy-Ipc-Token", "libzstd.1.dylib", "libzstd.dll"],
      mustNotContain: ["也不消除对运行系统 `libzstd.so.1` 的依赖"],
    },
    {
      name: "AGENTS.md documents cross-platform Zstd resolution, dual-arch macOS/Windows client bundles, and --uuid-file",
      text: AGENTS,
      mustContain: ["libzstd.1.dylib", "libzstd.dll", "osx-arm64", "osx-x64", "win-x64", "--uuid-file"],
      mustNotContain: ["Linux needs `libzstd.so.1`; NativeAOT builds also need the native toolchain."],
    },
    {
      name: "packaging/README.md and packaging/NOTICE.md cover macOS/Windows client bundles alongside Linux AppImage",
      text: `${PACKAGING_README}\n${PACKAGING_NOTICE}`,
      mustContain: ["zproxy-omp-client-", "https://github.com/facebook/zstd", "--extra-target osx-x64", "smoke-client-bundle.py"],
      mustNotContain: ["This AppImage includes the zproxy NativeAOT program"],
    },
  ];

  test.each(docParityCases)("$name", ({ text, mustContain, mustNotContain }) => {
    for (const needle of mustContain) expect(text).toContain(needle);
    for (const banned of mustNotContain) expect(text).not.toContain(banned);
  });

  const docsWithLinks = [
    { relPath: "README.md", text: README },
    { relPath: "docs/PROTOCOL.md", text: PROTOCOL },
    { relPath: "AGENTS.md", text: AGENTS },
    { relPath: "docs/OMP_PARITY.md", text: OMP_PARITY },
    { relPath: "packaging/README.md", text: PACKAGING_README },
    { relPath: "packaging/NOTICE.md", text: PACKAGING_NOTICE },
  ];

  test.each(docsWithLinks)("all relative Markdown links in $relPath resolve inside the repository", ({ relPath, text }) => {
    const docDir = dirname(join(REPO_ROOT, relPath));
    const broken = [];
    for (const { raw, target } of extractRelativeMarkdownLinks(text)) {
      const resolved = resolve(docDir, target);
      const relToRoot = relative(REPO_ROOT, resolved);
      if (relToRoot.startsWith("..") || isAbsolute(relToRoot) || !existsSync(resolved)) {
        broken.push(`${raw} -> ${relToRoot}`);
      }
    }
    expect(broken).toEqual([]);
  });

  test("AGENTS.md Verification command covers full OMP suite (including router & agy-fix), never bare `./*.test.mjs`", () => {
    const ompBunLines = agentsVerification
      .split(/\r?\n/)
      .filter((line) => /\bbun\s+(?:test|run\b)/.test(line) && !/\bcd\s+frontend\b/.test(line));
    expect(ompBunLines.length).toBeGreaterThan(0);

    // Every OMP test invocation listed in AGENTS.md must cover the full suite.
    for (const line of ompBunLines) {
      const usesPackageScript = /\bbun\s+run\s+(?:--cwd\s+plugins\/omp\s+)?test\b/.test(line);
      const listsAllGlobs =
        line.includes("./*.test.mjs") &&
        line.includes("./router/*.test.mjs") &&
        line.includes("./agy-fix/tests/*.test.mjs");
      expect(usesPackageScript || listsAllGlobs).toBe(true);
    }

    // Explicitly fail if the old incomplete command survived anywhere in Verification.
    expect(agentsVerification).not.toMatch(/bin\/bun test \.\/\*\.test\.mjs --timeout 30000/);
  });
});

describe("Wave 5 contract: AppImage bundle whitelist (plugins/omp/package.json files)", () => {
  const files = PACKAGE_JSON.files;
  const fileSet = new Set(files);

  test("package.json `files` obeys scripts/build-appimage.py rules, has no duplicates, and excludes Go sources & test/runtime artifacts", () => {
    expect(Array.isArray(files)).toBe(true);
    expect(files.length).toBeGreaterThan(0);
    // Duplicate entries are a silent maintenance smell.
    expect(fileSet.size).toBe(files.length);

    const forbiddenEntries = new Set([
      "gemini-web",
      "gemini-remote",
      "remote.json",
      "remote.example.json",
      "agent.db",
      "models.yml",
      "models.db",
      "shims.json",
      "routes.json",
    ]);

    for (const entry of files) {
      expect(typeof entry).toBe("string");
      expect(entry.length).toBeGreaterThan(0);
      // Matches copy_plugin() in scripts/build-appimage.py plus stricter dotfile/test bans.
      expect(entry.includes("/")).toBe(false);
      expect(entry.startsWith(".")).toBe(false);
      expect(entry).not.toBe(".");
      expect(entry).not.toBe("..");
      expect(entry.endsWith(".test.mjs")).toBe(false);
      expect(forbiddenEntries.has(entry)).toBe(false);
      expect(existsSync(join(OMP_DIR, entry))).toBe(true);
    }
  });

  test("every production .mjs file under plugins/omp has its top-level entry included in package.json `files`", () => {
    const prodFiles = walkProductionMjs(OMP_DIR);
    expect(prodFiles.length).toBeGreaterThan(0);

    const missingTopLevel = new Set();
    for (const rel of prodFiles) {
      const top = rel.split("/")[0];
      if (!fileSet.has(top)) missingTopLevel.add(top);
    }
    expect([...missingTopLevel].sort()).toEqual([]);
  });

  test("import closure of all bundled production .mjs files stays inside package.json `files` (no AppImage runtime ImportError)", () => {
    const prodFiles = walkProductionMjs(OMP_DIR);
    const brokenImports = [];

    for (const rel of prodFiles) {
      const top = rel.split("/")[0];
      if (!fileSet.has(top)) continue;
      const source = readFileSync(join(OMP_DIR, rel), "utf8");
      for (const spec of extractRelativeImportSpecifiers(source)) {
        const resolved = normalize(join(dirname(rel), spec)).replaceAll("\\", "/");
        if (resolved.startsWith("..")) {
          brokenImports.push(`${rel} -> ${spec} (escapes plugins/omp)`);
          continue;
        }
        const targetTop = resolved.split("/")[0];
        if (!existsSync(join(OMP_DIR, resolved))) {
          brokenImports.push(`${rel} -> ${spec} (missing target ${resolved})`);
          continue;
        }
        if (!fileSet.has(targetTop)) {
          brokenImports.push(`${rel} -> ${spec} (top-level '${targetTop}' missing from package.json.files)`);
        }
      }
    }
    expect(brokenImports).toEqual([]);
  });
});
