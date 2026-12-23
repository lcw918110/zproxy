#!/usr/bin/env python3
"""Prepare the pinned Forge library and its private Python environment."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

from bundle_support import PLUGIN, ROOT, read_upstream_config, run, sha256
from portable_forge import copy_portable_site

COMMIT = "52154c954a75486e738f306f51701f2b7b2180f2"
# All transitive runtime dependencies are version locked; no architecture-specific wheels.
DEPENDENCIES = (
    "httpx==0.29.0", "httpcore==1.0.9", "anyio==4.16.0",
    "typing-extensions==4.16.0", "certifi==2026.11.20", "idna==3.22",
    "h11==0.16.0", "tomli-w==1.2.0",
)


def venv_python(venv_dir: Path) -> Path:
    if os.name == "nt":
        return venv_dir / "Scripts" / "python.exe"
    return venv_dir / "bin" / "python"


def main():
    if sys.version_info < (3, 12):
        raise RuntimeError("Forge requires Python 3.12 or newer")
    spec = read_upstream_config()["forge"]
    if spec["commit"] != COMMIT:
        raise RuntimeError("Forge commit configuration does not match the pinned commit")
    destination = PLUGIN / "forge"
    destination.mkdir(parents=True, exist_ok=True)
    source = ROOT / "artifacts/cache/forge-source"
    source.parent.mkdir(parents=True, exist_ok=True)
    if not (source / ".git").is_dir():
        run(["git", "init", "--quiet", source])
    run(["git", "-C", source, "fetch", "--depth", "1", spec["repository"], COMMIT])
    actual = subprocess.check_output(["git", "-C", str(source), "rev-parse", "FETCH_HEAD"], text=True).strip()
    if actual != COMMIT:
        raise RuntimeError("Fetched Forge commit did not match pin")
    venv = destination / "venv"
    if venv.exists():
        shutil.rmtree(venv)
    run([sys.executable, "-m", "venv", venv])
    python = venv_python(venv)
    run([python, "-m", "pip", "install", "--disable-pip-version-check", "--no-deps", *DEPENDENCIES])
    site = subprocess.check_output(
        [str(python), "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"],
        text=True,
    ).strip()
    package = Path(site) / "forge"
    if package.exists():
        shutil.rmtree(package)
    with tempfile.TemporaryDirectory(prefix="forge-source-") as temporary:
        with tempfile.TemporaryFile() as archive:
            run(["git", "-C", source, "archive", COMMIT, "src/forge", "LICENSE"], stdout=archive)
            archive.seek(0)
            with tarfile.open(fileobj=archive) as data:
                data.extractall(temporary, filter="data")
        snapshot = Path(temporary)
        shutil.copytree(snapshot / "src/forge", package)
        shutil.copy2(snapshot / "LICENSE", destination / "FORGE-LICENSE")
    run([python, "-m", "unittest", "discover", "-s", PLUGIN / "forge-bridge", "-p", "test_*.py"])
    with tempfile.TemporaryDirectory(prefix="forge-portable-", dir=destination) as staging:
        payload = Path(staging) / "site-packages"
        copy_portable_site(Path(site), payload)
        old_payload = destination / "site-packages"
        if old_payload.exists():
            shutil.rmtree(old_payload)
        payload.rename(old_payload)

    code = '''import hashlib, importlib.metadata as m, json, pathlib
out = []
for d in m.distributions():
    if d.metadata['Name'].lower() in {'pip'}: continue
    files = [p for p in (d.files or []) if pathlib.Path(d.locate_file(p)).is_file()]
    licenses = [p for p in files if 'license' in str(p).lower()]
    out.append({'name': d.metadata['Name'], 'version': d.version, 'license': d.metadata.get('License-Expression') or d.metadata.get('License'), 'licenseFiles': [str(d.locate_file(p)) for p in licenses], 'files': {pathlib.PurePath(str(p)).as_posix(): hashlib.sha256(pathlib.Path(d.locate_file(p)).read_bytes()).hexdigest() for p in files if not str(p).endswith('.pyc')}})
print(json.dumps(out))'''
    dependencies = json.loads(subprocess.check_output([str(python), "-c", code], text=True))
    for dep in dependencies:
        dep["licenseFiles"] = {
            (Path("site-packages") / Path(p).relative_to(site)).as_posix(): sha256(p)
            for p in dep["licenseFiles"]
        }
    manifest = {
        "schema": 1,
        "source": {**spec, "license": "MIT", "licenseSha256": sha256(destination / "FORGE-LICENSE")},
        "sourceSha256": {
            p.relative_to(package).as_posix(): sha256(p)
            for p in sorted(package.rglob("*.py"))
        },
        "bridgeSha256": {p.name: sha256(p) for p in sorted((PLUGIN / "forge-bridge").glob("*.py"))},
        "dependencies": dependencies,
    }
    (destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Prepared Forge {COMMIT} in {destination}")


if __name__ == "__main__":
    main()
