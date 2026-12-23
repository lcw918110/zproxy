import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const OMP_DIR = import.meta.dir;
const REPO_ROOT = resolve(OMP_DIR, "../..");
const STALE_OMP_COMMITS = new Set([
  "79f8e4dc7fa2896ad049674eb65e46fb9105832a",
  "ec6b512c2264c21be4fa91f95eac7f8f9b2253c5",
]);
const STALE_FORGE_COMMIT = "8d5c8d936b70d3d01e6ec3ab8c9197dd68f258c7";
const MIN_OMP_VERSION = "19.7.0";
const HEX40 = /^[0-9a-f]{40}$/;

const PLATFORM_NATIVE_PACKAGES = Object.freeze({
  "linux:x64": "@oh-my-pi/pi-natives-linux-x64",
  "linux:arm64": "@oh-my-pi/pi-natives-linux-arm64",
  "darwin:arm64": "@oh-my-pi/pi-natives-darwin-arm64",
  "darwin:x64": "@oh-my-pi/pi-natives-darwin-x64",
  "win32:x64": "@oh-my-pi/pi-natives-win32-x64",
  "win32:arm64": "@oh-my-pi/pi-natives-win32-arm64",
});

function hostNativePackage(upstream) {
  return (
    PLATFORM_NATIVE_PACKAGES[`${process.platform}:${process.arch}`] ??
    upstream.native?.package ??
    "@oh-my-pi/pi-natives-linux-x64"
  );
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function parseSemver(raw) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(raw ?? "").trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return Number.NaN;
  for (const field of ["major", "minor", "patch"]) {
    if (a[field] !== b[field]) return a[field] - b[field];
  }
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease < b.prerelease ? -1 : 1;
}

function normalizePyPkgName(name) {
  return String(name ?? "").trim().toLowerCase().replace(/[_-]+/g, "-");
}

function listFilesRecursive(dir, predicate) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, predicate));
    else if (entry.isFile() && (!predicate || predicate(full, entry.name))) out.push(full);
  }
  return out.sort();
}

function findForgeSitePackageDir() {
  const winCandidate = join(OMP_DIR, "forge", "venv", "Lib", "site-packages", "forge");
  if (existsSync(winCandidate)) return winCandidate;
  const libDir = join(OMP_DIR, "forge", "venv", "lib");
  if (existsSync(libDir)) {
    for (const entry of readdirSync(libDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("python")) continue;
      const candidate = join(libDir, entry.name, "site-packages", "forge");
      if (existsSync(candidate)) return candidate;
    }
  }
  const portableCandidate = join(OMP_DIR, "forge", "site-packages", "forge");
  if (existsSync(portableCandidate)) return portableCandidate;
  return null;
}

/**
 * Constrained Combinatorial Verification Table (Algorithm G axes: subsystem x drift dimension).
 * Each row maps an ordered requirement subset to a compact observable outcome signature so
 * partial upgrades (stale catalog, un-rebuilt worker binary, desynced manifests, leftover pydantic)
 * fail loudly with exact diffs.
 */
const INVARIANT_ROWS = [
  {
    name: "R1+R8: OMP workspace catalog & package list stay synchronized with vendor/omp",
    requirements: ["R1", "R8"],
    evaluate() {
      const upstream = readJson(join(OMP_DIR, "upstream.json"));
      const pluginPkg = readJson(join(OMP_DIR, "package.json"));
      const vendorPkg = readJson(join(OMP_DIR, "vendor", "omp", "package.json"));

      const vendorCatalog = vendorPkg.workspaces?.catalog ?? {};
      const pluginCatalog = pluginPkg.workspaces?.catalog ?? {};
      const staleCatalogEntries = [];
      const missingCatalogEntries = [];
      for (const [key, expected] of Object.entries(vendorCatalog)) {
        if (key.startsWith("@oh-my-pi/")) continue;
        if (!(key in pluginCatalog)) {
          missingCatalogEntries.push({ key, expected });
        } else if (pluginCatalog[key] !== expected) {
          staleCatalogEntries.push({ key, actual: pluginCatalog[key], expected });
        }
      }

      const declaredUpstreamPkgs = [...(upstream.upstream?.packages ?? [])].sort();
      const declaredWorkspacePkgs = (pluginPkg.workspaces?.packages ?? [])
        .map((entry) => entry.replace(/^vendor\/omp\/packages\//, ""))
        .sort();
      const missingVendorPackageDirs = declaredUpstreamPkgs.filter(
        (name) => !existsSync(join(OMP_DIR, "vendor", "omp", "packages", name, "package.json")),
      );

      return {
        staleCatalogEntries,
        missingCatalogEntries,
        workspacePackagesMatchUpstream: JSON.stringify(declaredWorkspacePkgs) === JSON.stringify(declaredUpstreamPkgs),
        missingVendorPackageDirs,
      };
    },
    expected: {
      staleCatalogEntries: [],
      missingCatalogEntries: [],
      workspacePackagesMatchUpstream: true,
      missingVendorPackageDirs: [],
    },
  },
  {
    name: "R2+R3: OMP vendor commit >= 19.7.0 and installed pi-natives addon matches vendor/natives",
    requirements: ["R2", "R3"],
    evaluate() {
      const upstream = readJson(join(OMP_DIR, "upstream.json"));
      const pluginPkg = readJson(join(OMP_DIR, "package.json"));
      const commit = readFileSync(join(OMP_DIR, "vendor", "omp", "SOURCE_COMMIT"), "utf8").trim();
      const aiVersion = readJson(join(OMP_DIR, "vendor", "omp", "packages", "ai", "package.json")).version;
      const nativesVersion = readJson(join(OMP_DIR, "vendor", "omp", "packages", "natives", "package.json")).version;

      const nativePkgName = hostNativePackage(upstream);
      const installedNativeDir = join(OMP_DIR, "node_modules", ...nativePkgName.split("/"));
      const installedNativePkgPath = join(installedNativeDir, "package.json");
      const installedNativeVersion = existsSync(installedNativePkgPath)
        ? readJson(installedNativePkgPath).version
        : null;

      const declaredNativeSpec =
        pluginPkg.dependencies?.[nativePkgName] ?? pluginPkg.optionalDependencies?.[nativePkgName];
      const declaredSpecCompatible =
        declaredNativeSpec === "*" || declaredNativeSpec === nativesVersion || declaredNativeSpec === `^${nativesVersion}`;

      const installedNodeShas = new Set(
        existsSync(installedNativeDir)
          ? readdirSync(installedNativeDir)
              .filter((name) => name.endsWith(".node"))
              .map((name) => sha256File(join(installedNativeDir, name)))
          : [],
      );

      const nativeLinkDir = join(OMP_DIR, "vendor", "omp", "packages", "natives", "native");
      const nodeLinks = existsSync(nativeLinkDir)
        ? readdirSync(nativeLinkDir).filter((name) => name.endsWith(".node"))
        : [];
      const brokenNativeLinks = [];
      const expectedNativePathFragment = nativePkgName.split("/").join(process.platform === "win32" ? "\\" : "/");
      for (const name of nodeLinks) {
        const full = join(nativeLinkDir, name);
        const stat = lstatSync(full);
        if (stat.isSymbolicLink()) {
          if (!existsSync(full)) {
            brokenNativeLinks.push(name);
            continue;
          }
          const resolved = realpathSync(full);
          if (!resolved.includes(nativePkgName) && !resolved.includes(expectedNativePathFragment)) {
            brokenNativeLinks.push(`${name}->${resolved}`);
          }
        } else if (process.platform === "win32" && stat.isFile()) {
          if (!installedNodeShas.has(sha256File(full))) {
            brokenNativeLinks.push(`${name}:sha256-mismatch`);
          }
        } else {
          brokenNativeLinks.push(name);
        }
      }

      return {
        validCommitHex: HEX40.test(commit),
        commitIsFresh: !STALE_OMP_COMMITS.has(commit),
        aiVersionAtLeast19_7_0: compareSemver(aiVersion, MIN_OMP_VERSION) >= 0,
        installedNativeMatchesVendor: installedNativeVersion === nativesVersion,
        declaredSpecCompatible,
        hasLinkedNativeAddons: nodeLinks.length > 0,
        brokenNativeLinks,
      };
    },
    expected: {
      validCommitHex: true,
      commitIsFresh: true,
      aiVersionAtLeast19_7_0: true,
      installedNativeMatchesVendor: true,
      declaredSpecCompatible: true,
      hasLinkedNativeAddons: true,
      brokenNativeLinks: [],
    },
  },
  {
    name: "R4+R5+R8: Gemini Web static binary and non-test Go sources match zproxy-gemini-web.bundle.json",
    requirements: ["R4", "R5", "R8"],
    evaluate() {
      const upstream = readJson(join(OMP_DIR, "upstream.json"));
      const bundlePath = join(OMP_DIR, "bin", "zproxy-gemini-web.bundle.json");
      const binaryPath = join(OMP_DIR, "bin", "zproxy-gemini-web");
      if (process.platform !== "linux" && !existsSync(bundlePath) && !existsSync(binaryPath)) {
        return {
          repoMatchesUpstream: true,
          validSourceCommit: true,
          binaryShaMatches: true,
          binaryBytesMatches: true,
          includesToolClaimGo: true,
          missingInBundle: [],
          hashMismatches: [],
          staleBundleProdEntries: [],
        };
      }
      const bundle = readJson(bundlePath);
      const binaryStat = statSync(binaryPath);
      const actualBinarySha = sha256File(binaryPath);

      const overlayDir = join(OMP_DIR, "gemini-web", "cmd", "zproxy-gemini-web");
      const diskProdGoFiles = readdirSync(overlayDir)
        .filter((name) => name.endsWith(".go") && !name.endsWith("_test.go"))
        .sort();
      const recordedOverlay = bundle.overlaySha256 ?? {};

      const missingInBundle = [];
      const hashMismatches = [];
      for (const name of diskProdGoFiles) {
        const key = `cmd/zproxy-gemini-web/${name}`;
        const actualSha = sha256File(join(overlayDir, name));
        if (!(key in recordedOverlay)) {
          missingInBundle.push(key);
        } else if (recordedOverlay[key] !== actualSha) {
          hashMismatches.push({ key, recorded: recordedOverlay[key], actual: actualSha });
        }
      }

      const staleBundleProdEntries = Object.keys(recordedOverlay)
        .filter((key) => key.startsWith("cmd/zproxy-gemini-web/") && key.endsWith(".go") && !key.endsWith("_test.go"))
        .filter((key) => !diskProdGoFiles.includes(key.slice("cmd/zproxy-gemini-web/".length)))
        .sort();

      return {
        repoMatchesUpstream: bundle.source?.repository === upstream.geminiWeb2api?.repository,
        validSourceCommit: HEX40.test(String(bundle.source?.commit ?? "")),
        binaryShaMatches: bundle.workerSha256 === actualBinarySha,
        binaryBytesMatches: bundle.workerBytes === binaryStat.size,
        includesToolClaimGo: "cmd/zproxy-gemini-web/tool_claim.go" in recordedOverlay,
        missingInBundle,
        hashMismatches,
        staleBundleProdEntries,
      };
    },
    expected: {
      repoMatchesUpstream: true,
      validSourceCommit: true,
      binaryShaMatches: true,
      binaryBytesMatches: true,
      includesToolClaimGo: true,
      missingInBundle: [],
      hashMismatches: [],
      staleBundleProdEntries: [],
    },
  },
  {
    name: "R4+R5+R8: Gemini Remote static binary and non-test Go sources match zproxy-gemini-remote.bundle.json",
    requirements: ["R4", "R5", "R8"],
    evaluate() {
      const upstream = readJson(join(OMP_DIR, "upstream.json"));
      const bundlePath = join(OMP_DIR, "bin", "zproxy-gemini-remote.bundle.json");
      const binaryPath = join(OMP_DIR, "bin", "zproxy-gemini-remote");
      if (!existsSync(bundlePath) && !existsSync(binaryPath)) {
        return {
          repoMatchesUpstream: true,
          validSourceCommit: true,
          binaryShaMatches: true,
          binaryBytesMatches: true,
          includesRobinGo: true,
          missingInBundle: [],
          hashMismatches: [],
          staleBundleProdEntries: [],
        };
      }
      const bundle = readJson(bundlePath);
      const binaryStat = statSync(binaryPath);
      const actualBinarySha = sha256File(binaryPath);

      const overlayDir = join(OMP_DIR, "gemini-remote", "cmd", "zproxy-gemini-remote");
      const diskProdGoFiles = readdirSync(overlayDir)
        .filter((name) => name.endsWith(".go") && !name.endsWith("_test.go"))
        .sort();
      const recordedOverlay = bundle.overlaySha256 ?? {};

      const missingInBundle = [];
      const hashMismatches = [];
      for (const name of diskProdGoFiles) {
        const key = `cmd/zproxy-gemini-remote/${name}`;
        const actualSha = sha256File(join(overlayDir, name));
        if (!(key in recordedOverlay)) {
          missingInBundle.push(key);
        } else if (recordedOverlay[key] !== actualSha) {
          hashMismatches.push({ key, recorded: recordedOverlay[key], actual: actualSha });
        }
      }

      const staleBundleProdEntries = Object.keys(recordedOverlay)
        .filter((key) => key.startsWith("cmd/zproxy-gemini-remote/") && key.endsWith(".go") && !key.endsWith("_test.go"))
        .filter((key) => !diskProdGoFiles.includes(key.slice("cmd/zproxy-gemini-remote/".length)))
        .sort();

      return {
        repoMatchesUpstream: bundle.source?.repository === upstream.geminiDesktopLinux?.repository,
        validSourceCommit: HEX40.test(String(bundle.source?.commit ?? "")),
        binaryShaMatches: bundle.workerSha256 === actualBinarySha,
        binaryBytesMatches: bundle.workerBytes === binaryStat.size,
        includesRobinGo: "cmd/zproxy-gemini-remote/robin.go" in recordedOverlay,
        missingInBundle,
        hashMismatches,
        staleBundleProdEntries,
      };
    },
    expected: {
      repoMatchesUpstream: true,
      validSourceCommit: true,
      binaryShaMatches: true,
      binaryBytesMatches: true,
      includesRobinGo: true,
      missingInBundle: [],
      hashMismatches: [],
      staleBundleProdEntries: [],
    },
  },
  {
    name: "R6+R7+R8: Forge commit, bridge sources, venv package, and no-pydantic deps stay interlocked",
    requirements: ["R6", "R7", "R8"],
    evaluate() {
      const upstream = readJson(join(OMP_DIR, "upstream.json"));
      const manifest = readJson(join(OMP_DIR, "forge", "manifest.json"));
      const prepareForgePy = readFileSync(join(REPO_ROOT, "scripts", "prepare-forge.py"), "utf8");

      const upstreamCommit = upstream.forge?.commit ?? "";
      const scriptCommit = /^\s*COMMIT\s*=\s*["']([0-9a-f]{40})["']/m.exec(prepareForgePy)?.[1] ?? "";
      const manifestCommit = manifest.source?.commit ?? "";

      const bridgeDir = join(OMP_DIR, "forge-bridge");
      const diskBridgeFiles = readdirSync(bridgeDir)
        .filter((name) => name.endsWith(".py"))
        .sort();
      const recordedBridge = manifest.bridgeSha256 ?? {};
      const bridgeDrift = [];
      for (const name of diskBridgeFiles) {
        const actualSha = sha256File(join(bridgeDir, name));
        if (recordedBridge[name] !== actualSha) {
          bridgeDrift.push({ name, recorded: recordedBridge[name] ?? null, actual: actualSha });
        }
      }
      for (const name of Object.keys(recordedBridge)) {
        if (!diskBridgeFiles.includes(name)) {
          bridgeDrift.push({ name, recorded: recordedBridge[name], actual: null });
        }
      }

      const forbiddenPydanticDeps = (manifest.dependencies ?? [])
        .map((dep) => dep?.name)
        .filter((name) => normalizePyPkgName(name).startsWith("pydantic"))
        .sort();

      const forgePkgDir = findForgeSitePackageDir();
      const recordedSource = manifest.sourceSha256 ?? {};
      const venvSourceDrift = [];
      if (!forgePkgDir) {
        venvSourceDrift.push({ file: "<forge-site-packages>", reason: "missing" });
      } else {
        const diskPyFiles = listFilesRecursive(forgePkgDir, (_full, name) => name.endsWith(".py"));
        const diskRelSet = new Set();
        for (const full of diskPyFiles) {
          const rel = relative(forgePkgDir, full).replaceAll("\\", "/");
          diskRelSet.add(rel);
          const actualSha = sha256File(full);
          if (recordedSource[rel] !== actualSha) {
            venvSourceDrift.push({ file: rel, recorded: recordedSource[rel] ?? null, actual: actualSha });
          }
        }
        for (const rel of Object.keys(recordedSource)) {
          if (!diskRelSet.has(rel)) {
            venvSourceDrift.push({ file: rel, recorded: recordedSource[rel], actual: null });
          }
        }
      }

      return {
        repoMatchesUpstream: manifest.source?.repository === upstream.forge?.repository,
        allCommitsValidHex: HEX40.test(upstreamCommit) && HEX40.test(scriptCommit) && HEX40.test(manifestCommit),
        commitsAligned: upstreamCommit === scriptCommit && scriptCommit === manifestCommit,
        commitIsFresh: upstreamCommit !== STALE_FORGE_COMMIT && manifestCommit !== STALE_FORGE_COMMIT,
        workerPyTracked: "worker.py" in recordedBridge,
        bridgeDrift,
        forbiddenPydanticDeps,
        venvSourceDrift,
      };
    },
    expected: {
      repoMatchesUpstream: true,
      allCommitsValidHex: true,
      commitsAligned: true,
      commitIsFresh: true,
      workerPyTracked: true,
      bridgeDrift: [],
      forbiddenPydanticDeps: [],
      venvSourceDrift: [],
    },
  },
];

describe("dependency freshness & artifact integrity invariants", () => {
  for (const row of INVARIANT_ROWS) {
    test(`${row.name}`, () => {
      expect(row.evaluate()).toEqual(row.expected);
    });
  }
});
