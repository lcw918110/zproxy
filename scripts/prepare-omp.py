#!/usr/bin/env python3
"""Prepare the newest OMP sources and production dependencies for the active or selected target."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import zipfile

from bundle_support import (
    OMP_TARGETS,
    PLUGIN,
    ROOT,
    detect_host_target,
    download_file,
    read_source_commit,
    read_upstream_config,
    resolve,
    run,
    source_snapshot,
)


def version_tuple(text):
    return tuple(int(part) for part in text.split(".") if part.isdigit())


def prepare_bun(config, target_name, cache, supplied, verify_execution=True):
    target_spec = OMP_TARGETS[target_name]
    bun_exe = target_spec["bun_exe"]
    spec = dict(config["bun"], asset=target_spec["bun_asset"])
    if supplied:
        binary = Path(supplied).resolve()
    else:
        resolved = resolve(spec)
        asset = Path(spec["asset"])
        archive = download_file(resolved["url"], cache / "bun" / asset.name, resolved["sha256"])
        binary = cache / "bun" / Path(resolved["tag"]).name / target_name / bun_exe
        binary.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(archive) as source:
            member = f"{asset.stem}/{bun_exe}"
            if member not in source.namelist():
                matches = [name for name in source.namelist() if Path(name).name == bun_exe]
                if len(matches) != 1:
                    raise RuntimeError(f"Cannot locate {bun_exe} inside {asset.name}.")
                member = matches[0]
            binary.write_bytes(source.read(member))
        if os.name != "nt":
            binary.chmod(0o755)
    version = "cross"
    if verify_execution:
        version = subprocess.check_output([str(binary), "--version"], text=True).strip()
        if version_tuple(version) < version_tuple(spec["minimumVersion"]):
            raise RuntimeError(f"Bun {version} is older than the supported {spec['minimumVersion']}.")
    return binary, version


def native_version(root):
    return json.loads((root / "vendor/omp/packages/natives/package.json").read_text(encoding="utf-8"))


def link_native(target_name):
    target_spec = OMP_TARGETS[target_name]
    native_pkg = target_spec["native_pkg"]
    node_tag = target_spec["node_tag"]
    expected = native_version(PLUGIN)["version"]
    addon_dir = PLUGIN / "node_modules" / native_pkg
    addon_pkg = addon_dir / "package.json"
    if not addon_pkg.is_file():
        raise RuntimeError(f"The platform native addon {native_pkg} was not installed.")
    installed = json.loads(addon_pkg.read_text(encoding="utf-8"))["version"]
    if installed != expected:
        print(
            f"Warning: the published native addon is {installed} but the OMP source is "
            f"{expected}; linking the published binaries anyway."
        )
    unified = addon_dir / f"pi_natives.{node_tag}.node"
    baseline = addon_dir / f"pi_natives.{node_tag}-baseline.node"
    modern = addon_dir / f"pi_natives.{node_tag}-modern.node"
    links = []
    if unified.is_file():
        links.append((unified.name, unified))
    if baseline.is_file():
        links.append((baseline.name, baseline))
    if modern.is_file():
        links.append((modern.name, modern))
    if not links:
        raise RuntimeError(f"The {target_name} native addons were not installed in {addon_dir}.")
    if unified.is_file() and not baseline.is_file():
        links.append((baseline.name, unified))
    if unified.is_file() and not modern.is_file():
        links.append((modern.name, unified))
    native_dir = PLUGIN / "vendor/omp/packages/natives/native"
    native_dir.mkdir(parents=True, exist_ok=True)
    for existing in native_dir.glob("*.node"):
        existing.unlink(missing_ok=True)
    for name, source in links:
        destination = native_dir / name
        destination.unlink(missing_ok=True)
        try:
            destination.symlink_to(os.path.relpath(source, destination.parent))
        except OSError:
            shutil.copy2(source, destination)


def main():
    host_target = detect_host_target()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", help="Use an existing OMP checkout; its HEAD is the newest source.")
    parser.add_argument("--bun", help="Use an existing Bun executable instead of the newest release.")
    parser.add_argument("--target", choices=sorted(OMP_TARGETS), default=host_target,
                        help="Runtime identifier to prepare (defaults to the active host).")
    parser.add_argument("--extra-target", action="append", default=[], choices=sorted(OMP_TARGETS),
                        help="Additional same-OS CPU target(s) whose native OMP addon should also be installed.")
    parser.add_argument("--cache", type=Path, default=ROOT / "artifacts/cache")
    arguments = parser.parse_args()
    target_name = arguments.target
    if target_name != host_target:
        raise RuntimeError(
            f"Run prepare-omp.py natively on {target_name} (current host is {host_target}) "
            "so Bun resolves and verifies the matching platform native addon."
        )
    host_os = host_target.split("-", 1)[0]
    extra_targets = sorted(set(arguments.extra_target) - {target_name})
    for extra in extra_targets:
        if extra.split("-", 1)[0] != host_os:
            raise RuntimeError(f"--extra-target {extra} does not share host OS family with {host_target}.")
    config = read_upstream_config()
    cache = arguments.cache.resolve()
    cache.mkdir(parents=True, exist_ok=True)
    bun, bun_version = prepare_bun(config, target_name, cache, arguments.bun, verify_execution=True)
    source = source_snapshot(
        config["upstream"],
        cache,
        arguments.source,
        "omp",
        tuple(["LICENSE", "package.json", *["packages/" + name for name in config["upstream"]["packages"]]]),
    )
    upstream_pkg = json.loads((source / "package.json").read_text(encoding="utf-8"))
    upstream_catalog = (upstream_pkg.get("workspaces") or {}).get("catalog") or {}
    plugin_pkg_path = PLUGIN / "package.json"
    plugin_pkg = json.loads(plugin_pkg_path.read_text(encoding="utf-8"))
    plugin_catalog = plugin_pkg["workspaces"]["catalog"]
    changed_catalog = False
    for k, v in upstream_catalog.items():
        if not k.startswith("@oh-my-pi/") and plugin_catalog.get(k) != v:
            plugin_catalog[k] = v
            changed_catalog = True
    natives_pkg_path = source / "packages/natives/package.json"
    if natives_pkg_path.is_file():
        natives_ver = json.loads(natives_pkg_path.read_text(encoding="utf-8")).get("version")
        if natives_ver:
            for dep_bucket in ("dependencies", "optionalDependencies"):
                deps = plugin_pkg.get(dep_bucket)
                if isinstance(deps, dict):
                    for pkg_key in list(deps):
                        if pkg_key.startswith("@oh-my-pi/pi-natives-") and deps[pkg_key] != natives_ver:
                            deps[pkg_key] = natives_ver
                            changed_catalog = True
    if changed_catalog:
        plugin_pkg_path.write_text(json.dumps(plugin_pkg, indent=2) + "\n", encoding="utf-8")
    (PLUGIN / "bun.lock").unlink(missing_ok=True)
    install_cmd = [bun, "install", "--omit=dev", "--ignore-scripts", "--save-text-lockfile"]
    if extra_targets:
        install_cmd.append("--cpu=*")
    run(install_cmd, cwd=PLUGIN)
    if not (PLUGIN / "bun.lock").is_file():
        raise RuntimeError("The OMP install did not write its dependency lockfile.")
    link_native(target_name)
    for extra in extra_targets:
        extra_pkg = PLUGIN / "node_modules" / OMP_TARGETS[extra]["native_pkg"] / "package.json"
        if not extra_pkg.is_file():
            raise RuntimeError(f"Expected extra native addon package for {extra} at {extra_pkg}.")
    viewer_manifest = PLUGIN / "vendor/omp/packages/coding-agent/src/export/html/viewer.generated.json"
    if not viewer_manifest.is_file():
        viewer_manifest.write_text(json.dumps({"file": "viewer.js", "integrity": ""}) + "\n", encoding="utf-8")
    (PLUGIN / "bin/agy-shim").unlink(missing_ok=True)
    run([bun, "install", "--production", "--ignore-scripts", "--omit=peer"], cwd=PLUGIN / "plugins")
    run([bun, PLUGIN / "patch-upstream.mjs", source])
    (PLUGIN / "bin").mkdir(exist_ok=True)
    dest_bun = PLUGIN / "bin" / OMP_TARGETS[target_name]["bun_exe"]
    if bun.resolve() != dest_bun.resolve():
        shutil.copy2(bun, dest_bun)
        if os.name != "nt":
            dest_bun.chmod(0o755)
    run(
        [
            dest_bun,
            "-e",
            'import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry"; '
            'import activateAgyFix from "./agy-fix/src/main.mjs"; '
            'if (typeof ModelRegistry !== "function" || typeof activateAgyFix !== "function") '
            'throw new Error("OMP import failed"); process.exit(0);',
        ],
        cwd=PLUGIN,
    )
    commit = read_source_commit(source)
    print(f"OMP {commit} prepared for {target_name} at {source}")
    print(f"Bun {bun_version}: {dest_bun}")


if __name__ == "__main__":
    main()
