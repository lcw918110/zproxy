namespace ZProxy

open System
open System.IO
open System.Reflection
open System.Runtime.InteropServices
open System.Threading

module Zstd =

    [<Literal>]
    let DefaultWindowLog = 23
    [<Literal>]
    let MaxChunkBytes = 65536

    [<Struct; StructLayout(LayoutKind.Sequential)>]
    type private Buffer =
        val mutable Pointer: nativeint
        val mutable Size: unativeint
        val mutable Position: unativeint
        new(pointer, size) = { Pointer = pointer; Size = unativeint size; Position = 0un }

    let private resolverGate = obj()
    let mutable private resolverInstalled = false

    let private resolveZstd (libraryName: string) (assembly: Assembly) (searchPath: Nullable<DllImportSearchPath>) : nativeint =
        if libraryName <> "zstd" then 0n
        else
            let baseDir = AppContext.BaseDirectory
            let bundledNames =
                if OperatingSystem.IsWindows() then [ "libzstd.dll"; "zstd.dll"; "libzstd-1.dll" ]
                elif OperatingSystem.IsMacOS() then [ "libzstd.1.dylib"; "libzstd.dylib" ]
                else [ "libzstd.so.1"; "libzstd.so" ]
            let systemNames =
                if OperatingSystem.IsWindows() then [ "libzstd.dll"; "zstd.dll"; "libzstd-1.dll"; "zstd" ]
                elif OperatingSystem.IsMacOS() then [ "libzstd.1.dylib"; "libzstd.dylib"; "zstd" ]
                else [ "libzstd.so.1"; "libzstd.so"; "zstd" ]
            let fallbackPaths =
                if OperatingSystem.IsMacOS() then
                    [ "/opt/homebrew/lib/libzstd.1.dylib"
                      "/opt/homebrew/lib/libzstd.dylib"
                      "/usr/local/lib/libzstd.1.dylib"
                      "/usr/local/lib/libzstd.dylib"
                      "/opt/local/lib/libzstd.1.dylib" ]
                else []
            let mutable handle = 0n
            for dir in [ baseDir; (if String.IsNullOrWhiteSpace(baseDir) then "" else Path.Combine(baseDir, "lib")) ] do
                if not (String.IsNullOrWhiteSpace(dir)) then
                    for name in bundledNames do
                        let candidate = Path.Combine(dir, name)
                        if handle = 0n && File.Exists(candidate) then
                            NativeLibrary.TryLoad(candidate, &handle) |> ignore
            for name in systemNames do
                if handle = 0n then
                    NativeLibrary.TryLoad(name, assembly, searchPath, &handle) |> ignore
                if handle = 0n then
                    NativeLibrary.TryLoad(name, &handle) |> ignore
            for candidate in fallbackPaths do
                if handle = 0n && File.Exists(candidate) then
                    NativeLibrary.TryLoad(candidate, &handle) |> ignore
            handle

    let private ensureResolver () =
        if not (Volatile.Read(&resolverInstalled)) then
            lock resolverGate (fun () ->
                if not resolverInstalled then
                    try
                        NativeLibrary.SetDllImportResolver(typeof<Buffer>.Assembly, DllImportResolver(resolveZstd))
                    with :? InvalidOperationException -> ()
                    Volatile.Write(&resolverInstalled, true))

    // Resolved dynamically across Linux, macOS, and Windows (bundled or system libzstd).
    module private Native =
        [<DllImport("zstd", EntryPoint = "ZSTD_createCStream")>]
        extern nativeint createCompressor()
        [<DllImport("zstd", EntryPoint = "ZSTD_freeCStream")>]
        extern unativeint freeCompressor(nativeint context)
        [<DllImport("zstd", EntryPoint = "ZSTD_initCStream")>]
        extern unativeint initCompressor(nativeint context, int level)
        [<DllImport("zstd", EntryPoint = "ZSTD_CCtx_setParameter")>]
        extern unativeint setCompressor(nativeint context, int parameter, int value)
        [<DllImport("zstd", EntryPoint = "ZSTD_compressStream2")>]
        extern unativeint compress(nativeint context, Buffer& output, Buffer& input, int operation)
        [<DllImport("zstd", EntryPoint = "ZSTD_createDStream")>]
        extern nativeint createDecompressor()
        [<DllImport("zstd", EntryPoint = "ZSTD_freeDStream")>]
        extern unativeint freeDecompressor(nativeint context)
        [<DllImport("zstd", EntryPoint = "ZSTD_initDStream")>]
        extern unativeint initDecompressor(nativeint context)
        [<DllImport("zstd", EntryPoint = "ZSTD_DCtx_setParameter")>]
        extern unativeint setDecompressor(nativeint context, int parameter, int value)
        [<DllImport("zstd", EntryPoint = "ZSTD_decompressStream")>]
        extern unativeint decompress(nativeint context, Buffer& output, Buffer& input)
        [<DllImport("zstd", EntryPoint = "ZSTD_isError")>]
        extern uint32 isError(unativeint code)
        [<DllImport("zstd", EntryPoint = "ZSTD_getErrorName")>]
        extern nativeint errorName(unativeint code)

    let private check code =
        if Native.isError(code) <> 0u then
            raise (InvalidDataException("Zstd: " + Marshal.PtrToStringAnsi(Native.errorName(code))))

    let private checkWindow name value =
        if value < 10 || value > 27 then invalidArg name "Window log must be between 10 and 27"

    /// One owner uses each context. Flush retains its compression history.
    type StreamingCompressor(level: int, ?windowLog: int) =
        let gate = obj()
        let window = defaultArg windowLog DefaultWindowLog
        let mutable context = 0n
        let inputBytes = GC.AllocateUninitializedArray<byte>(MaxChunkBytes, pinned = true)
        let outputBytes = GC.AllocateUninitializedArray<byte>(MaxChunkBytes, pinned = true)
        let inputPointer = Marshal.UnsafeAddrOfPinnedArrayElement(inputBytes, 0)
        let outputPointer = Marshal.UnsafeAddrOfPinnedArrayElement(outputBytes, 0)
        let outputStore = new MemoryStream(MaxChunkBytes)
        do
            checkWindow "windowLog" window
            ensureResolver ()
            context <- Native.createCompressor()
            if context = 0n then raise (OutOfMemoryException("Cannot create Zstd compressor"))
            try
                Native.initCompressor(context, level) |> check
                Native.setCompressor(context, 101, window) |> check
            with _ ->
                Native.freeCompressor(context) |> ignore
                context <- 0n
                reraise()

        member _.CompressChunk(data: ReadOnlySpan<byte>, flush: bool) : byte[] =
            if data.Length > MaxChunkBytes then invalidArg "data" "Compression input exceeds 65536 bytes"
            Monitor.Enter(gate)
            try
                ObjectDisposedException.ThrowIf((context = 0n), "Zstd compressor")
                data.CopyTo(inputBytes.AsSpan())
                outputStore.SetLength(0L)
                let mutable input = Buffer(inputPointer, data.Length)
                let operation = if flush then 1 else 0
                let mutable doneWriting = false
                while not doneWriting do
                    let before = input.Position
                    let mutable output = Buffer(outputPointer, outputBytes.Length)
                    let remaining = Native.compress(context, &output, &input, operation)
                    check remaining
                    let count = int output.Position
                    outputStore.Write(outputBytes, 0, count)
                    if outputStore.Length > int64 (MaxChunkBytes * 2) then
                        raise (InvalidDataException("Zstd output exceeds the record bound"))
                    doneWriting <- input.Position = input.Size && (not flush || remaining = 0un)
                    if not doneWriting && before = input.Position && count = 0 then
                        raise (InvalidDataException("Zstd compressor made no progress"))
                outputStore.ToArray()
            finally
                GC.KeepAlive(inputBytes)
                GC.KeepAlive(outputBytes)
                Monitor.Exit(gate)

        interface IDisposable with
            member _.Dispose() =
                lock gate (fun () ->
                    if context <> 0n then
                        Native.freeCompressor(context) |> ignore
                        context <- 0n
                        outputStore.Dispose())

    /// Reject large windows before allocation and bound output for each record.
    type StreamingDecompressor(?maxWindowLog: int) =
        let gate = obj()
        let window = defaultArg maxWindowLog DefaultWindowLog
        let mutable context = 0n
        let inputBytes = GC.AllocateUninitializedArray<byte>(MaxChunkBytes, pinned = true)
        let outputBytes = GC.AllocateUninitializedArray<byte>(MaxChunkBytes, pinned = true)
        let inputPointer = Marshal.UnsafeAddrOfPinnedArrayElement(inputBytes, 0)
        let outputPointer = Marshal.UnsafeAddrOfPinnedArrayElement(outputBytes, 0)
        let outputStore = new MemoryStream(MaxChunkBytes)
        do
            checkWindow "maxWindowLog" window
            ensureResolver ()
            context <- Native.createDecompressor()
            if context = 0n then raise (OutOfMemoryException("Cannot create Zstd decompressor"))
            try
                Native.initDecompressor(context) |> check
                Native.setDecompressor(context, 100, window) |> check
            with _ ->
                Native.freeDecompressor(context) |> ignore
                context <- 0n
                reraise()

        member _.DecompressChunk(compressed: ReadOnlySpan<byte>, ?maxOutputBytes: int) : byte[] =
            let limit = defaultArg maxOutputBytes MaxChunkBytes
            if compressed.Length > MaxChunkBytes then invalidArg "compressed" "Record exceeds 65536 bytes"
            if limit < 1 || limit > MaxChunkBytes then invalidArg "maxOutputBytes" "Output bound must be between 1 and 65536"
            Monitor.Enter(gate)
            try
                ObjectDisposedException.ThrowIf((context = 0n), "Zstd decompressor")
                compressed.CopyTo(inputBytes.AsSpan())
                outputStore.SetLength(0L)
                let mutable input = Buffer(inputPointer, compressed.Length)
                let mutable readAgain = compressed.Length > 0
                while readAgain do
                    let before = input.Position
                    let capacity = min outputBytes.Length (limit - int outputStore.Length + 1)
                    let mutable output = Buffer(outputPointer, capacity)
                    Native.decompress(context, &output, &input) |> check
                    let count = int output.Position
                    if outputStore.Length + int64 count > int64 limit then
                        raise (InvalidDataException("Zstd output exceeds the record bound"))
                    outputStore.Write(outputBytes, 0, count)
                    readAgain <- input.Position < input.Size || count = capacity
                    if readAgain && before = input.Position && count = 0 then
                        raise (InvalidDataException("Zstd decompressor made no progress"))
                outputStore.ToArray()
            finally
                GC.KeepAlive(inputBytes)
                GC.KeepAlive(outputBytes)
                Monitor.Exit(gate)

        interface IDisposable with
            member _.Dispose() =
                lock gate (fun () ->
                    if context <> 0n then
                        Native.freeDecompressor(context) |> ignore
                        context <- 0n
                        outputStore.Dispose())
