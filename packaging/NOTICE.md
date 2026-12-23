# Runtime contents and source

This distribution (`zproxy-omp-linux-x64.AppImage` on Linux, or
`zproxy-omp-client-<target>.tar.gz|.zip` on macOS and Windows) includes the
zproxy NativeAOT program, Bun, the pinned Oh My Pi source, its production
JavaScript dependencies, its target-platform native addon, the bundled pure-Python
Forge tool-call repair modules, the in-process agy-fix runtime patch, and the
bundled native Zstd library (plus the non-glibc shared-library closure on Linux
AppImage builds). OMP support remains optional: pass `--omp` to use it.
No upstream account or credential is included.

The build records source revisions, download hashes, the npm lock hash, library
versions/provenance (and on Linux the required glibc version) in
`usr/share/zproxy/bundle.json` (AppImage) or `bundle.json` (macOS/Windows client
bundles). The same manifest is published beside the archive.
The bundled OMP package sources are in `usr/lib/zproxy/omp/vendor/omp` (AppImage)
or `omp/vendor/omp` (client bundles); the checked zproxy
patch is `patch-upstream.mjs` inside `omp/`. JavaScript package licenses and
native third-party notices remain in their original package directories.
The routing engine and host bridge in `omp/router` and
`omp/shim` are maintained in this repository. They began as a
snapshot of the MIT-licensed `omp-shims` project and have been reorganised and
edited here; the provenance and license terms are recorded in
`omp/NOTICE-shims.md` (copied here as `omp-shims-NOTICE.md`).

OMP source: https://github.com/can1357/oh-my-pi

Gemini Web protocol library source (pristine snapshot linked into the optional Linux server `zproxy-gemini-web` static Go worker): https://github.com/Mag1cFall/Gemini-Web2API

Gemini Remote Robin protocol library source (pristine snapshot linked into the optional Linux server `zproxy-gemini-remote` static Go worker): https://github.com/KyongSik-Yoon/gemini-desktop-linux

routing layer provenance (omp-shims snapshot, reorganized here): https://github.com/PamelaSprin47685ghall/omp-shims

Bun source and JavaScriptCore notices: https://github.com/oven-sh/bun

.NET source: https://github.com/dotnet/runtime

Zstandard (libzstd) source: https://github.com/facebook/zstd

AppImage runtime source (Linux AppImage builds): https://github.com/AppImage/type2-runtime

The applicable `.NET`, Zstd, Bun, OMP, Forge, `omp-shims`, and (on Linux)
`system` and AppImage license files are included in this
directory. On Linux AppImage builds, the distribution package and source package versions for each copied
system library are in the manifest, and their corresponding sources are available
from the Ubuntu package archive at https://archive.ubuntu.com/ubuntu/pool/ for
the official CI build. The build does not copy a host .NET SDK, npm cache,
credential store, or user configuration into the archive.

The host provides the operating system kernel, platform C/system libraries (Linux
glibc, macOS libSystem/Security, or Windows Win32/Schannel), standard system configuration, and CA
trust roots. On Linux, the minimum glibc version is measured from the bundled ELF files;
it is not a claim of compatibility with every Linux distribution. Optional OMP
CLI features or Forge Python 3.12+ tool-call repair that invoke host programs still require those programs.
