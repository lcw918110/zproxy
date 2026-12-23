#!/usr/bin/env python3
"""Pack a self-contained portable zproxy client bundle (.tar.gz on POSIX, .zip on Windows)."""

import argparse
import ctypes.util
import gzip
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import time
import zipfile

from bundle_support import (
    OMP_TARGETS,
    PLUGIN,
    ROOT,
    detect_host_target,
    download,
    download_file,
    latest_sha256,
    latest_tag,
    read_lock,
    read_source_commit,
    resolve,
    run,
    sha256,
)
from portable_forge import copy_portable_site


def output(arguments, **options):
    return subprocess.check_output([str(value) for value in arguments], text=True, **options)


def copy_file(source: Path, destination: Path, executable: bool = False) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)
    if executable and os.name != "nt":
        destination.chmod(0o755)


def source_epoch() -> int:
    try:
        raw = output(["git", "show", "-s", "--format=%ct", "HEAD"], cwd=ROOT).strip()
        if raw.isdigit():
            return int(raw)
    except Exception:
        pass
    return int(time.time())


def matches_target_binary_abi(path: Path, target_name: str) -> bool:
    """Verify ELF / Mach-O / PE64 magic and CPU architecture match target_name."""
    import struct
    try:
        header = path.read_bytes()[:4096]
    except OSError:
        return False
    if target_name.startswith("linux-"):
        if len(header) < 20 or header[:4] != b"\x7fELF" or header[4] != 2 or header[5] != 1:
            return False
        (machine,) = struct.unpack_from("<H", header, 18)
        expected = 0xB7 if target_name.endswith("-arm64") else 0x3E
        return machine == expected
    if target_name.startswith("osx-"):
        if len(header) < 8:
            return False
        expected = 0x0100000C if target_name.endswith("-arm64") else 0x01000007
        (magic_le,) = struct.unpack_from("<I", header, 0)
        if magic_le == 0xFEEDFACF:
            (cputype,) = struct.unpack_from("<I", header, 4)
            return cputype == expected
        (magic_be, nfat) = struct.unpack_from(">II", header, 0)
        if magic_be == 0xCAFEBABE and 1 <= nfat <= 16 and len(header) >= 8 + nfat * 20:
            for idx in range(nfat):
                (cputype,) = struct.unpack_from(">I", header, 8 + idx * 20)
                if cputype == expected:
                    return True
        return False
    if target_name.startswith("win-"):
        if len(header) < 0x40 or header[:2] != b"MZ":
            return False
        (pe_offset,) = struct.unpack_from("<I", header, 0x3C)
        if pe_offset + 6 > len(header):
            try:
                with path.open("rb") as stream:
                    stream.seek(pe_offset)
                    pe_head = stream.read(6)
            except OSError:
                return False
        else:
            pe_head = header[pe_offset : pe_offset + 6]
        if len(pe_head) < 6 or pe_head[:4] != b"PE\x00\x00":
            return False
        (machine,) = struct.unpack_from("<H", pe_head, 4)
        expected = 0xAA64 if target_name.endswith("-arm64") else 0x8664
        return machine == expected
    return False


def assert_target_binary_abi(path: Path, target_name: str, label: str) -> None:
    if not matches_target_binary_abi(path, target_name):
        raise RuntimeError(f"{label} ({path}) does not match target ABI {target_name}.")


def resolve_windows_zstd_release(target_name: str, cache: Path) -> tuple[Path, str]:
    repository = "facebook/zstd"
    tag = latest_tag(repository)
    suffix = "win-arm64" if target_name == "win-arm64" else "win64"
    asset = f"zstd-{tag}-{suffix}.zip"
    url = f"https://github.com/{repository}/releases/download/{tag}/{asset}"
    expected = latest_sha256(repository, tag, asset)
    archive = download_file(url, cache / "zstd" / asset, expected)
    extracted = cache / "zstd" / tag / target_name / "libzstd.dll"
    extracted.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive) as zf:
        matches = [name for name in zf.namelist() if Path(name).name.lower() == "libzstd.dll"]
        if not matches:
            raise RuntimeError(f"Official {asset} did not contain libzstd.dll.")
        extracted.write_bytes(zf.read(matches[0]))
    assert_target_binary_abi(extracted, target_name, "Downloaded libzstd.dll")
    return extracted, f"github:{repository}@{tag}:{asset}"


def build_macos_zstd_from_release(target_name: str, cache: Path) -> tuple[Path, str]:
    repository = "facebook/zstd"
    tag = latest_tag(repository)
    version = tag.lstrip("v")
    asset = f"zstd-{version}.tar.gz"
    built = cache / "zstd" / tag / target_name / "libzstd.1.dylib"
    if built.is_file() and matches_target_binary_abi(built, target_name):
        return built, f"github-source:{repository}@{tag}:{asset}"
    url = f"https://github.com/{repository}/releases/download/{tag}/{asset}"
    expected = latest_sha256(repository, tag, asset)
    archive = download_file(url, cache / "zstd" / asset, expected)
    arch = "arm64" if target_name.endswith("-arm64") else "x86_64"
    cpus = os.cpu_count() or 4
    with tempfile.TemporaryDirectory(prefix="zproxy-zstd-src-") as temporary:
        with tarfile.open(archive, "r:gz") as tf:
            tf.extractall(temporary, filter="data")
        extracted_dirs = [p for p in Path(temporary).iterdir() if p.is_dir() and (p / "lib/Makefile").is_file()]
        if not extracted_dirs:
            raise RuntimeError(f"Official {asset} did not contain lib/Makefile.")
        src_dir = extracted_dirs[0]
        make_cmd = [
            "make",
            "-C",
            str(src_dir / "lib"),
            f"-j{cpus}",
            "libzstd-release",
            "CC=clang",
            f"MOREFLAGS=-arch {arch} -mmacosx-version-min=12.0",
        ]
        if arch != "x86_64":
            make_cmd.append("ZSTD_NO_ASM=1")
        run(make_cmd)
        candidate = (src_dir / "lib/libzstd.1.dylib").resolve(strict=True)
        built.parent.mkdir(parents=True, exist_ok=True)
        copy_file(candidate, built, executable=True)
    assert_target_binary_abi(built, target_name, "Compiled libzstd.1.dylib")
    return built, f"github-source:{repository}@{tag}:{asset}"


def resolve_target_bun(lock: dict, target_name: str, cache: Path) -> tuple[Path, str]:
    target_spec = OMP_TARGETS[target_name]
    bun_exe = target_spec["bun_exe"]
    local_bun = PLUGIN / "bin" / bun_exe
    if target_name == detect_host_target() and local_bun.is_file() and matches_target_binary_abi(local_bun, target_name):
        return local_bun, output([local_bun, "--version"]).strip()
    spec = dict(lock["bun"], asset=target_spec["bun_asset"])
    resolved = resolve(spec)
    asset = Path(spec["asset"])
    tag_leaf = Path(resolved["tag"]).name
    bun_version = tag_leaf[len("bun-v"):] if tag_leaf.startswith("bun-v") else tag_leaf.lstrip("v")
    archive = download_file(resolved["url"], cache / "bun" / asset.name, resolved["sha256"])
    binary = cache / "bun" / tag_leaf / target_name / bun_exe
    if not (binary.is_file() and matches_target_binary_abi(binary, target_name)):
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
    assert_target_binary_abi(binary, target_name, "Downloaded Bun executable")
    return binary, bun_version


def locate_zstd_library(target_name: str, cache: Path, supplied: Path | None, extra_dirs: tuple[Path, ...] = ()) -> tuple[Path, str]:
    spec = OMP_TARGETS[target_name]
    names = spec["zstd_names"]
    host_target = detect_host_target()

    if supplied is not None:
        resolved = supplied.resolve(strict=True)
        if not resolved.is_file():
            raise RuntimeError(f"--zstd-lib does not name a file: {supplied}")
        assert_target_binary_abi(resolved, target_name, "--zstd-lib")
        return resolved, "supplied:--zstd-lib"

    env_override = os.environ.get("ZPROXY_ZSTD_LIB", "").strip()
    if env_override:
        resolved = Path(env_override).resolve(strict=True)
        if not resolved.is_file():
            raise RuntimeError(f"ZPROXY_ZSTD_LIB does not name a file: {env_override}")
        assert_target_binary_abi(resolved, target_name, "ZPROXY_ZSTD_LIB")
        return resolved, "supplied:ZPROXY_ZSTD_LIB"

    search_dirs: list[Path] = list(extra_dirs)
    if target_name.startswith("osx-") and host_target.startswith("osx-"):
        search_dirs.extend([
            Path("/opt/homebrew/opt/zstd/lib"),
            Path("/opt/homebrew/lib"),
            Path("/usr/local/opt/zstd/lib"),
            Path("/usr/local/lib"),
            Path("/opt/local/lib"),
        ])
    elif target_name.startswith("linux-") and host_target.startswith("linux-"):
        ldconfig = Path("/sbin/ldconfig")
        if ldconfig.is_file():
            arch_marker = "AArch64" if target_name.endswith("-arm64") else "x86-64"
            try:
                listing = output([ldconfig, "-p"], env=dict(os.environ, LC_ALL="C"))
                for line in listing.splitlines():
                    match = re.match(r"\s*(\S+) \(([^)]+)\) => (/\S+)$", line)
                    if match and match.group(1) in names and arch_marker in match.group(2):
                        candidate = Path(match.group(3)).resolve(strict=True)
                        if matches_target_binary_abi(candidate, target_name):
                            return candidate, f"system:ldconfig:{candidate}"
            except Exception:
                pass
        gnu_triplet = "aarch64-linux-gnu" if target_name.endswith("-arm64") else "x86_64-linux-gnu"
        search_dirs.extend([
            Path(f"/usr/lib/{gnu_triplet}"),
            Path(f"/lib/{gnu_triplet}"),
            Path("/usr/lib64"),
            Path("/usr/lib"),
        ])
    elif target_name.startswith("win-") and host_target.startswith("win-"):
        for entry in os.environ.get("PATH", "").split(os.pathsep):
            if entry.strip():
                search_dirs.append(Path(entry.strip()))
        vcpkg = os.environ.get("VCPKG_INSTALLATION_ROOT", "").strip()
        if vcpkg:
            triplet = "arm64-windows" if target_name.endswith("-arm64") else "x64-windows"
            search_dirs.append(Path(vcpkg) / "installed" / triplet / "bin")
        search_dirs.extend([
            Path("C:/msys64/mingw64/bin"),
            Path("C:/ProgramData/chocolatey/bin"),
        ])

    for folder in search_dirs:
        if not folder.is_dir():
            continue
        for name in names:
            candidate = folder / name
            if candidate.is_file():
                real = candidate.resolve(strict=True)
                if matches_target_binary_abi(real, target_name):
                    return real, f"host:{real}"

    if target_name == host_target:
        found = ctypes.util.find_library("zstd")
        if found and Path(found).is_file():
            real = Path(found).resolve(strict=True)
            if matches_target_binary_abi(real, target_name):
                return real, f"ctypes:{real}"

    if target_name in ("win-x64", "win-arm64"):
        return resolve_windows_zstd_release(target_name, cache)
    if target_name in ("osx-arm64", "osx-x64") and host_target.startswith("osx-"):
        return build_macos_zstd_from_release(target_name, cache)

    raise RuntimeError(
        f"Cannot locate native zstd library ({', '.join(names)}) for {target_name}. "
        "Install zstd or pass --zstd-lib PATH."
    )


def normalize_macos_dylib(dylib_path: Path) -> None:
    dylib_path.chmod(0o755)
    run(["install_name_tool", "-id", f"@rpath/{dylib_path.name}", dylib_path])
    run(["codesign", "--force", "--sign", "-", dylib_path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def audit_macos_macho_dependencies(paths: list[Path]) -> None:
    allowed_prefixes = ("/usr/lib/", "/System/Library/", "@rpath/")
    for binary in paths:
        listing = output(["otool", "-L", binary]).splitlines()
        for raw in listing[1:]:
            dep = raw.strip().split(" (", 1)[0].strip()
            if not dep:
                continue
            if not dep.startswith(allowed_prefixes):
                raise RuntimeError(
                    f"Non-portable macOS dynamic library reference in {binary.name}: {dep}"
                )


def is_link_or_junction(path: Path) -> bool:
    return path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction())


def remove_link_or_junction(path: Path) -> None:
    if os.name == "nt":
        try:
            if is_link_or_junction(path) and path.is_dir():
                os.rmdir(path)
                return
        except OSError:
            pass
    try:
        path.unlink()
    except IsADirectoryError:
        os.rmdir(path)
    except PermissionError:
        if os.name == "nt":
            os.rmdir(path)
        else:
            raise


def resolve_bundled_link_target(link: Path, bundle_root: Path, source_omp: Path | None = None) -> Path:
    """Resolve a bundle link target, remapping Windows absolute intra-PLUGIN workspace links onto bundle_root/omp."""
    target = link.resolve(strict=True)
    if target.is_relative_to(bundle_root):
        return target
    if source_omp is not None and target.is_relative_to(source_omp):
        mapped = (bundle_root / "omp" / target.relative_to(source_omp)).resolve(strict=True)
        if mapped.is_relative_to(bundle_root):
            return mapped
    raise RuntimeError(f"A bundle symlink points outside the bundle root: {link} -> {target}")


def materialize_all_symlinks(root: Path, source_omp: Path | None = None) -> None:
    """Replace internal symlinks with real files/directories so Windows .zip archives carry zero symlinks."""
    root = root.resolve(strict=True)
    resolved_source_omp = source_omp.resolve(strict=True) if source_omp is not None else None
    # Remove unused CLI .bin symlink folders and workspace .node symlinks before expanding package links,
    # keeping exactly one copy of the platform .node addon inside node_modules/@oh-my-pi/pi-natives-<tag>/.
    for bin_links in (
        root / "omp/node_modules/.bin",
        root / "omp/plugins/node_modules/.bin",
    ):
        if bin_links.exists():
            shutil.rmtree(bin_links)
    for native_workspace_dir in (
        root / "omp/vendor/omp/packages/natives/native",
        root / "omp/node_modules/@oh-my-pi/pi-natives/native",
    ):
        if native_workspace_dir.is_dir():
            for node_entry in list(native_workspace_dir.glob("*.node")):
                if is_link_or_junction(node_entry) or node_entry.is_file():
                    remove_link_or_junction(node_entry)

    visited_passes = 0
    while True:
        symlinks: list[Path] = []
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            base = Path(dirpath)
            for name in dirnames + filenames:
                candidate = base / name
                if is_link_or_junction(candidate):
                    symlinks.append(candidate)
        if not symlinks:
            break
        visited_passes += 1
        if visited_passes > 8:
            raise RuntimeError("Cyclic or excessive symlink nesting in client bundle.")
        for link in symlinks:
            if not is_link_or_junction(link):
                continue
            target = resolve_bundled_link_target(link, root, resolved_source_omp)
            remove_link_or_junction(link)
            if target.is_dir():
                shutil.copytree(target, link, symlinks=False)
            else:
                shutil.copy2(target, link)


def relativize_internal_symlinks(root: Path, source_omp: Path | None = None) -> None:
    """Rewrite any absolute intra-PLUGIN symlinks inside a POSIX bundle into portable relative symlinks."""
    root = root.resolve(strict=True)
    resolved_source_omp = source_omp.resolve(strict=True) if source_omp is not None else None
    for directory, names, files in os.walk(root, followlinks=False):
        for name in names + files:
            link = Path(directory) / name
            if is_link_or_junction(link):
                target = resolve_bundled_link_target(link, root, resolved_source_omp)
                if link.is_symlink() and Path(os.readlink(link)).is_absolute():
                    rel = os.path.relpath(target, link.parent)
                    remove_link_or_junction(link)
                    link.symlink_to(rel)


def check_links(root: Path) -> None:
    root = root.resolve(strict=True)
    for directory, names, files in os.walk(root, followlinks=False):
        for name in names + files:
            path = Path(directory) / name
            if is_link_or_junction(path):
                target = path.resolve(strict=True)
                if not target.is_relative_to(root):
                    raise RuntimeError(f"A bundle link points outside the bundle root: {path} -> {target}")


def copy_client_omp(destination: Path, target_name: str, materialize_links: bool, lock: dict, cache: Path) -> tuple[list[Path], str]:
    target_spec = OMP_TARGETS[target_name]
    native_pkg = target_spec["native_pkg"]
    bun_exe = target_spec["bun_exe"]
    included = set(json.loads((PLUGIN / "package.json").read_text(encoding="utf-8"))["files"])
    for name in included:
        if "/" in name or name in (".", "..") or not (PLUGIN / name).exists():
            raise RuntimeError(f"Invalid or missing runtime package entry: {name}")

    native_workspace_src = (PLUGIN / "vendor/omp/packages/natives/native").resolve()

    def ignored(directory, names):
        ignored_names = {".git", ".cache", "__pycache__"}
        if materialize_links:
            ignored_names.add(".bin")
        current = Path(directory)
        if current == PLUGIN:
            ignored_names.update(set(names) - included)
        if current == PLUGIN / "forge":
            ignored_names.update({"venv", "site-packages"})
        try:
            if current.resolve() == native_workspace_src:
                ignored_names.update(name for name in names if name.endswith(".node"))
        except OSError:
            pass
        return ignored_names.intersection(names)

    shutil.copytree(PLUGIN, destination, symlinks=True, ignore=ignored)
    copy_portable_site(PLUGIN / "forge/site-packages", destination / "forge/site-packages")

    scope_dir = destination / "node_modules/@oh-my-pi"
    target_leaf_name = native_pkg.split("/", 1)[1]
    if scope_dir.is_dir():
        for child in list(scope_dir.iterdir()):
            if child.name.startswith("pi-natives-") and child.name != target_leaf_name:
                if is_link_or_junction(child) or child.is_file():
                    remove_link_or_junction(child)
                else:
                    shutil.rmtree(child)

    addon_dir = destination / "node_modules" / native_pkg
    addons = sorted(addon_dir.glob("*.node")) if addon_dir.is_dir() else []
    if not addons:
        raise RuntimeError(
            f"Missing target native addon in {addon_dir}; run scripts/prepare-omp.py on {target_name} first."
        )

    bun_source, bun_version = resolve_target_bun(lock, target_name, cache)
    copy_file(bun_source, destination / "bin" / bun_exe, executable=True)

    if materialize_links:
        materialize_all_symlinks(destination.parent, source_omp=PLUGIN)
        addons = sorted((destination / "node_modules" / native_pkg).glob("*.node"))
    else:
        relativize_internal_symlinks(destination.parent, source_omp=PLUGIN)
        native_dir = destination / "vendor/omp/packages/natives/native"
        if native_dir.is_dir():
            for existing in list(native_dir.glob("*.node")):
                existing.unlink(missing_ok=True)
            primary = addons[0]
            rel = os.path.relpath(primary, native_dir)
            (native_dir / primary.name).symlink_to(rel)
    return addons, bun_version


def copy_client_notices(lock: dict, cache: Path, bundle_root: Path, dotnet_root: Path | None) -> None:
    licenses = bundle_root / "licenses"
    copy_file(PLUGIN / "vendor/omp/LICENSE", licenses / "OMP-LICENSE")
    copy_file(PLUGIN / "NOTICE-shims.md", licenses / "omp-shims-NOTICE.md")
    if (PLUGIN / "forge/FORGE-LICENSE").is_file():
        copy_file(PLUGIN / "forge/FORGE-LICENSE", licenses / "FORGE-LICENSE")
    copy_file(download(lock["bunLicense"], cache / "Bun-LICENSE.md"), licenses / "Bun-LICENSE.md")
    zstd_spec = lock.get("zstdLicense") or {"repository": "facebook/zstd", "raw": "LICENSE"}
    copy_file(download(zstd_spec, cache / "Zstd-LICENSE"), licenses / "Zstd-LICENSE")
    if dotnet_root is not None:
        for name in ("LICENSE.txt", "ThirdPartyNotices.txt"):
            candidate = dotnet_root / name
            if candidate.is_file():
                copy_file(candidate, licenses / "dotnet" / name)
    for name in ("LICENSE", "LICENSE.md", "LICENSE.txt"):
        if (ROOT / name).is_file():
            copy_file(ROOT / name, licenses / "zproxy" / name)
    copy_file(ROOT / "packaging/NOTICE.md", licenses / "NOTICE.md")


def write_tar_gz(bundle_dir: Path, destination: Path, epoch: int) -> None:
    def reset_tarinfo(info: tarfile.TarInfo) -> tarfile.TarInfo:
        info.uid = 0
        info.gid = 0
        info.uname = "root"
        info.gname = "root"
        info.mtime = epoch
        return info

    entries: list[Path] = [bundle_dir]
    for dirpath, dirnames, filenames in os.walk(bundle_dir, followlinks=False):
        dirnames.sort()
        filenames.sort()
        base = Path(dirpath)
        for d in dirnames:
            entries.append(base / d)
        for f in filenames:
            entries.append(base / f)

    with destination.open("wb") as raw_out:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw_out, mtime=epoch) as gz_out:
            with tarfile.open(mode="w", fileobj=gz_out, format=tarfile.PAX_FORMAT) as archive:
                for entry in entries:
                    arcname = entry.relative_to(bundle_dir.parent).as_posix()
                    archive.add(entry, arcname=arcname, recursive=False, filter=reset_tarinfo)


def write_zip(bundle_dir: Path, destination: Path, epoch: int) -> None:
    clamped = max(epoch, 315532800)  # ZIP DOS timestamp minimum is 1980-01-01
    dt = time.gmtime(clamped)[:6]
    files: list[Path] = []
    dirs: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(bundle_dir, followlinks=False):
        dirnames.sort()
        filenames.sort()
        base = Path(dirpath)
        for d in dirnames:
            dirs.append(base / d)
        for f in filenames:
            files.append(base / f)

    with zipfile.ZipFile(destination, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for folder in dirs:
            arcname = folder.relative_to(bundle_dir.parent).as_posix().rstrip("/") + "/"
            info = zipfile.ZipInfo(arcname, date_time=dt)
            info.external_attr = (stat.S_IFDIR | 0o755) << 16
            zf.writestr(info, b"")
        for file_path in files:
            if is_link_or_junction(file_path):
                raise RuntimeError(f"Refusing to write unmaterialized symlink into .zip: {file_path}")
            arcname = file_path.relative_to(bundle_dir.parent).as_posix()
            info = zipfile.ZipInfo(arcname, date_time=dt)
            mode = 0o755 if os.access(file_path, os.X_OK) or file_path.suffix.lower() in {".exe", ".dll", ".node"} else 0o644
            info.external_attr = (stat.S_IFREG | mode) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            with file_path.open("rb") as src, zf.open(info, "w") as dst:
                shutil.copyfileobj(src, dst, length=1024 * 1024)


def default_output_path(target_name: str) -> Path:
    ext = ".zip" if target_name.startswith("win-") else ".tar.gz"
    return ROOT / "artifacts" / f"zproxy-omp-client-{target_name}{ext}"


def main() -> None:
    host_target = detect_host_target()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, help="Published NativeAOT ZProxy executable.")
    parser.add_argument("--target", choices=sorted(OMP_TARGETS), default=host_target)
    parser.add_argument("--output", type=Path, help="Destination .tar.gz or .zip path.")
    parser.add_argument("--zstd-lib", type=Path, help="Explicit native libzstd shared library to bundle.")
    parser.add_argument("--stage-zstd-into", type=Path,
                        help="Only resolve and copy the target native libzstd into this directory, then exit.")
    parser.add_argument("--materialize-symlinks", action="store_true",
                        help="Force materializing all internal symlinks even for .tar.gz archives.")
    parser.add_argument("--cache", type=Path, default=ROOT / "artifacts/cache")
    parser.add_argument("--dotnet-root", type=Path, help="SDK directory for .NET license notices.")
    arguments = parser.parse_args()

    target_name = arguments.target
    target_spec = OMP_TARGETS[target_name]
    cache = arguments.cache.resolve()
    cache.mkdir(parents=True, exist_ok=True)
    canonical_zstd_name = target_spec["zstd_names"][0]

    if arguments.stage_zstd_into is not None:
        stage_dir = arguments.stage_zstd_into.resolve()
        stage_dir.mkdir(parents=True, exist_ok=True)
        zstd_source, provenance = locate_zstd_library(target_name, cache, arguments.zstd_lib, (stage_dir,))
        staged = stage_dir / canonical_zstd_name
        if zstd_source.resolve() != staged.resolve():
            copy_file(zstd_source, staged, executable=True)
        if target_name.startswith("osx-") and host_target.startswith("osx-"):
            normalize_macos_dylib(staged)
        print(f"Staged {staged} ({provenance})")
        return

    if arguments.binary is None:
        parser.error("--binary is required unless --stage-zstd-into is used.")
    binary = arguments.binary.resolve()
    if not binary.is_file():
        parser.error(f"--binary does not exist: {binary}")
    if not target_name.startswith("win-") and not os.access(binary, os.X_OK):
        parser.error("--binary must be an executable NativeAOT binary.")

    if not (PLUGIN / "vendor/omp/SOURCE_COMMIT").is_file():
        raise RuntimeError("Run scripts/prepare-omp.py first.")
    if not (PLUGIN / "agy-fix/src/main.mjs").is_file():
        raise RuntimeError("Missing plugins/omp/agy-fix/src/main.mjs.")
    if not (PLUGIN / "forge/site-packages/forge").is_dir() or not (PLUGIN / "forge/manifest.json").is_file():
        raise RuntimeError("Run scripts/prepare-forge.py before bundling the client runtime.")
    for required_entry in ("local.mjs", "forge-worker.mjs", "forge-bridge/worker.py", "error-redact.mjs", "node_modules", "plugins/node_modules"):
        if not (PLUGIN / required_entry).exists():
            raise RuntimeError(f"The OMP runtime is incomplete: {required_entry}")

    destination = (arguments.output or default_output_path(target_name)).resolve()
    is_zip = destination.suffix.lower() == ".zip"
    if not is_zip and not destination.name.endswith(".tar.gz"):
        parser.error("--output must end with .tar.gz or .zip.")
    materialize_links = is_zip or arguments.materialize_symlinks

    zstd_source, zstd_provenance = locate_zstd_library(
        target_name,
        cache,
        arguments.zstd_lib,
        (binary.parent, binary.parent / "lib"),
    )

    dotnet = shutil.which("dotnet")
    dotnet_root = arguments.dotnet_root or (Path(dotnet).resolve().parent if dotnet else None)
    lock = read_lock()
    epoch = source_epoch()
    destination.parent.mkdir(parents=True, exist_ok=True)

    core_exe_name = "ZProxy.exe" if target_name.startswith("win-") else "ZProxy"
    bun_exe_name = target_spec["bun_exe"]
    folder_name = f"zproxy-omp-client-{target_name}"

    with tempfile.TemporaryDirectory(prefix="zproxy-client-pack-", dir=destination.parent) as temporary:
        bundle_root = Path(temporary) / folder_name
        bundle_root.mkdir(parents=True)

        bundled_core = bundle_root / core_exe_name
        copy_file(binary, bundled_core, executable=True)
        if target_name.startswith("osx-") and host_target.startswith("osx-"):
            run(["codesign", "--force", "--sign", "-", bundled_core], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        bundled_zstd = bundle_root / "lib" / canonical_zstd_name
        copy_file(zstd_source, bundled_zstd, executable=True)
        if target_name.startswith("osx-") and host_target.startswith("osx-"):
            normalize_macos_dylib(bundled_zstd)

        bundled_omp = bundle_root / "omp"
        addons, bun_version = copy_client_omp(bundled_omp, target_name, materialize_links=materialize_links, lock=lock, cache=cache)
        bundled_bun = bundled_omp / "bin" / bun_exe_name

        for artifact_label, artifact_path in [
            ("ZProxy core binary", bundled_core),
            ("Bundled zstd library", bundled_zstd),
            ("Bundled Bun executable", bundled_bun),
            *[(f"Native addon {addon.name}", addon) for addon in addons],
        ]:
            assert_target_binary_abi(artifact_path, target_name, artifact_label)

        if target_name.startswith("osx-") and host_target.startswith("osx-"):
            audit_macos_macho_dependencies([bundled_core, bundled_zstd, bundled_bun, *addons])

        copy_client_notices(lock, cache, bundle_root, dotnet_root.resolve() if dotnet_root else None)

        forge_manifest = json.loads((PLUGIN / "forge/manifest.json").read_text(encoding="utf-8"))
        try:
            git_commit = output(["git", "rev-parse", "HEAD"], cwd=ROOT).strip()
        except Exception:
            git_commit = "unknown"

        manifest = {
            "schema": 1,
            "kind": "client-bundle",
            "target": target_name,
            "archiveFormat": "zip" if is_zip else "tar.gz",
            "symlinksMaterialized": materialize_links,
            "zproxyCommit": git_commit,
            "zproxyExecutable": core_exe_name,
            "zproxySha256": sha256(bundled_core),
            "bunExecutable": f"omp/bin/{bun_exe_name}",
            "bunSha256": sha256(bundled_bun),
            "zstdLibrary": {
                "path": f"lib/{canonical_zstd_name}",
                "sha256": sha256(bundled_zstd),
                "provenance": zstd_provenance,
            },
            "nativeAddonPackage": target_spec["native_pkg"],
            "nativeAddonSha256": {path.name: sha256(path) for path in addons},
            "forgeCommit": (forge_manifest.get("source") or {}).get("commit", ""),
            "upstream": {
                "config": lock,
                "ompCommit": read_source_commit(PLUGIN / "vendor/omp"),
                "ompVersion": json.loads((PLUGIN / "vendor/omp/package.json").read_text(encoding="utf-8")).get("version"),
                "bunVersion": bun_version,
            },
            "npmLockSha256": sha256(PLUGIN / "bun.lock"),
            "upstreamPatchSha256": sha256(PLUGIN / "patch-upstream.mjs"),
        }
        manifest_path = bundle_root / "bundle.json"
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

        if materialize_links:
            for dirpath, dirnames, filenames in os.walk(bundle_root, followlinks=False):
                for entry_name in dirnames + filenames:
                    entry = Path(dirpath) / entry_name
                    if is_link_or_junction(entry):
                        raise RuntimeError(f"Unmaterialized symlink remained in bundle: {entry}")
        else:
            check_links(bundle_root)

        if is_zip:
            write_zip(bundle_root, destination, epoch)
        else:
            write_tar_gz(bundle_root, destination, epoch)

        digest_path = Path(str(destination) + ".sha256")
        digest_path.write_text(f"{sha256(destination)}  {destination.name}\n", encoding="utf-8")
        manifest_sidecar = (
            destination.with_name(destination.name[:-7] + ".bundle.json")
            if destination.name.endswith(".tar.gz")
            else destination.with_suffix(".bundle.json")
        )
        copy_file(manifest_path, manifest_sidecar)

    print(f"Client bundle: {destination}")
    print(f"Target: {target_name} ({'zip, zero symlinks' if is_zip else 'tar.gz'}), zstd: {canonical_zstd_name}")


if __name__ == "__main__":
    main()
