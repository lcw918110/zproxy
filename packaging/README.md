# Linux AppImage

The normal `zproxy-linux-x64` artifact contains the small NativeAOT core. The
optional `zproxy-omp-linux-x64` artifact is a real AppImage containing that core,
Bun, OMP source, its production packages and native addon, the in-process agy-fix patch, and the non-glibc
shared-library closure. Pass `--omp` to activate the OMP plugin. Merely using
the larger AppImage does not start OMP.

## Build

Use Ubuntu 24.04 x86-64, Python 3.12 or newer, Git, and the .NET SDK selected by
`global.json`. Install `clang`, `libzstd-dev`, `zlib1g-dev`, `libssl-dev`, and
`desktop-file-utils`. Then run from the repository root:

```sh
python3 scripts/prepare-omp.py
python3 scripts/prepare-gemini-web.py
python3 scripts/prepare-gemini-remote.py
python3 scripts/prepare-forge.py
plugins/omp/bin/bun run --cwd plugins/omp test
dotnet publish src/ZProxy/ZProxy.fsproj --configuration Release \
  --runtime linux-x64 --self-contained true -p:PublishAot=true \
  --output artifacts/linux-x64
python3 scripts/smoke-native.py --binary artifacts/linux-x64/ZProxy
python3 scripts/smoke-omp.py --binary artifacts/linux-x64/ZProxy --omp-dir plugins/omp
python3 scripts/build-appimage.py --binary artifacts/linux-x64/ZProxy
python3 scripts/smoke-appimage.py --image artifacts/zproxy-omp-linux-x64.AppImage
```

`prepare-omp.py` fetches the newest OMP default-branch commit and the newest Bun
release; `upstream.json` names only where each newest revision comes from.
`--source PATH` and `--bun PATH` use a local checkout or executable instead, and
their own HEAD or version is what gets recorded. `bun.lock` is a build artifact:
the prepare script deletes it and lets Bun resolve the newest catalog and
dependencies without running lifecycle scripts. The OMP patch is idempotent over
one exact anchor per edit, so it reapplies or skips after upstream moves and fails
loudly when the anchor disappears. The routing engine and host bridge live in
this repository (`router/`, `shim/`, `presets/`) and are not fetched or patched
at build time.

A downloaded artifact is checked against the checksum its release publishes when
one exists; a release with no published checksum is still downloaded and recorded
by tag. The build writes the OMP commit, the Bun version, and the addon digest that it actually used into `bundle.json`, so
a later audit reads what ran rather than a separate version table.

## Contents and use

The image includes these important paths:

| Path inside the image | Purpose |
| --- | --- |
| `usr/bin/ZProxy` | NativeAOT core |
| `usr/bin/bun` | Pinned baseline x86-64 Bun |
| `usr/lib/zproxy/omp` | Optional plugin and complete OMP runtime graph |
| `usr/lib/zproxy/omp/bin/zproxy-gemini-web` | Optional slim static Go Gemini Web protocol worker (when prepared) |
| `usr/lib/zproxy/omp/bin/zproxy-gemini-remote` | Optional slim static Go Gemini Remote (Robin gRPC) protocol worker (when prepared) |
| `usr/lib/zproxy/omp/forge/site-packages` | Bundled Forge and its pure-Python dependencies |
| `usr/lib/zproxy/omp/agy-fix` | In-process agy-fix runtime patch (system-prompt demotion, chunked replay, stateless recovery) |
| `usr/lib/zproxy/lib` | zstd, OpenSSL, and non-glibc dependency closure |
| `usr/share/zproxy/bundle.json` | Source, lock, binary, library, and platform provenance |
| `usr/share/licenses/zproxy-omp` | Runtime notices; npm notices also remain in their packages |

For a client, use the same client arguments as the small core and add `--omp`.
Only the server takes `--omp-config`. A server configuration and its credential
database are runtime inputs; neither is copied into the AppImage. `AppRun`
sets the bundled OMP and Bun paths and then passes every argument to the core.
The normal `ZPROXY_OMP_DIR`, `ZPROXY_BUN`, `--omp-dir`, and `--bun` overrides
remain available.

No host Bun or .NET installation is needed at runtime. Forge tool calls require
Python 3.12 or newer as `python3` on the service's `PATH`. The image ships the
Forge modules, not the build host's virtual environment. The host supplies the
Linux kernel, compatible glibc, and CA trust roots. The manifest records the
maximum GLIBC symbol version used by the ELF files. This is a minimum ABI
requirement, not a promise about every distribution. Optional outside programs
used by unrelated OMP CLI features are not application runtime dependencies.

An AppImage can run through FUSE, or be extracted without FUSE:

```sh
chmod +x zproxy-omp-linux-x64.AppImage
./zproxy-omp-linux-x64.AppImage --appimage-extract
./squashfs-root/AppRun --help
```

CI tests the actual extracted image. It imports the bundled official OMP
modules, starts the official CLI help, runs the ordinary proxy smoke, and runs
the split OMP and AG flows against isolated fake upstreams. These flows check
streaming before EOF, concurrent requests, remote credentials, public reports,
signature recovery, and clean worker shutdown. A successful image upload
requires all these checks to pass.

## macOS and Windows client bundles

For macOS (`osx-arm64`, `osx-x64`) and Windows (`win-x64`, `win-arm64`) clients,
`scripts/build-client-bundle.py` packs a self-contained portable client archive
(`zproxy-omp-client-<target>.tar.gz` on macOS/POSIX, zero-symlink
`zproxy-omp-client-<target>.zip` on Windows) alongside `.sha256` and
`.bundle.json` provenance sidecars:

| Path inside `zproxy-omp-client-<target>/` | Purpose |
| --- | --- |
| `ZProxy` or `ZProxy.exe` | NativeAOT core executable |
| `lib/libzstd.1.dylib` or `lib/libzstd.dll` | ABI-verified native Zstd shared library loaded automatically from `./lib` |
| `omp/bin/bun` or `omp/bin/bun.exe` | Target-matched bundled Bun executable |
| `omp/` | Client OMP decoder runtime, single target `@oh-my-pi/pi-natives-*` addon, `agy-fix`, and `forge/site-packages` |
| `bundle.json` | Target, binary, addon, zstd, Forge, and upstream commit/checksum provenance |
| `licenses/` | Runtime notices for zproxy, .NET, Zstd, Bun, OMP, shims, and Forge |

Because `Omp.fs` resolves `./omp` and `./omp/bin/bun(.exe)` relative to
`AppContext.BaseDirectory`, extracted client bundles run directly with
`./ZProxy client --server http(s)://... --uuid-file /path/to/uuid --omp` without
extra path flags or host Bun/.NET installations. `scripts/smoke-client-bundle.py`
verifies sidecar digests, binary Mach-O/PE ABI headers, zero external Homebrew
dylib linkage on macOS, zero symlinks in Windows `.zip` bundles, hermetic
ordinary proxy forwarding, `--uuid-file` BOM/CRLF handling, streaming OMP SSE,
and the Python Forge tool-call callback loop before CI uploads the bundle.
