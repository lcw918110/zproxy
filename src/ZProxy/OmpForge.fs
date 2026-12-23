namespace ZProxy

open System
open System.Collections.Concurrent
open System.IO
open System.Net
open System.Net.Http
open System.Runtime.ExceptionServices
open System.Security.Cryptography
open System.Text
open System.Text.Json
open System.Threading
open System.Threading.Tasks
open Microsoft.AspNetCore.Builder
open Microsoft.AspNetCore.Hosting
open Microsoft.AspNetCore.Hosting.Server
open Microsoft.AspNetCore.Hosting.Server.Features
open Microsoft.AspNetCore.Http
open Microsoft.AspNetCore.Server.Kestrel.Core
open Microsoft.Extensions.DependencyInjection
open Microsoft.Extensions.Logging

/// Manage bounded local request capture and the shared per-worker Forge callback host.
module OmpForge =
    /// Spool one request body to a private delete-on-close file while streaming it onward.
    type RequestCapture(source: Stream, folder: string, maxBytes: int64) =
        inherit Stream()
        let path = Path.Combine(folder, "request-" + Guid.NewGuid().ToString("N"))
        let options =
            let value =
                FileStreamOptions(
                    Mode = FileMode.CreateNew,
                    Access = FileAccess.Write,
                    Share = (FileShare.Read ||| FileShare.Delete),
                    Options = (FileOptions.Asynchronous ||| FileOptions.DeleteOnClose))
            if not (OperatingSystem.IsWindows()) then
                value.UnixCreateMode <- Nullable(UnixFileMode.UserRead ||| UnixFileMode.UserWrite)
            value
        let file = new FileStream(path, options)
        let ready = TaskCompletionSource<int64>(TaskCreationOptions.RunContinuationsAsynchronously)
        let mutable length = 0L
        let mutable disposed = 0

        member _.WaitAsync(ct: CancellationToken) = ready.Task.WaitAsync(ct)

        member _.OpenRead() =
            new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite ||| FileShare.Delete, 16384, FileOptions.Asynchronous)

        override _.CanRead = true
        override _.CanWrite = false
        override _.CanSeek = false
        override _.Length = raise (NotSupportedException())
        override _.Position with get () = raise (NotSupportedException()) and set _ = raise (NotSupportedException())
        override _.Flush() = ()
        override _.Seek(_, _) = raise (NotSupportedException())
        override _.SetLength(_) = raise (NotSupportedException())
        override _.Write(_, _, _) = raise (NotSupportedException())
        override this.Read(buffer, offset, count) = this.ReadAsync(buffer, offset, count, CancellationToken.None).GetAwaiter().GetResult()
        override this.ReadAsync(buffer, offset, count, ct) = this.ReadAsync(buffer.AsMemory(offset, count), ct).AsTask()
        override _.ReadAsync(buffer: Memory<byte>, ct: CancellationToken) = ValueTask<int>(task {
            try
                let! count = source.ReadAsync(buffer, ct)
                if count > 0 then
                    if length + int64 count > maxBytes then
                        raise (InvalidDataException("The OMP request exceeds 64 MiB."))
                    do! file.WriteAsync(buffer.Slice(0, count), ct)
                    length <- length + int64 count
                elif buffer.Length > 0 then
                    do! file.FlushAsync(ct)
                    ready.TrySetResult(length) |> ignore
                return count
            with error ->
                ready.TrySetException(error) |> ignore
                return raise error
        })
        override _.Dispose(disposing) =
            if disposing && Interlocked.Exchange(&disposed, 1) = 0 then
                ready.TrySetCanceled() |> ignore
                file.Dispose()
            base.Dispose(disposing)

    /// Transfer response-stream disposal ownership to a single idempotent callback.
    let ownResponse (response: HttpResponseMessage) (close: unit -> unit) (ct: CancellationToken) = task {
        let original = response.Content
        let! source = original.ReadAsStreamAsync(ct)
        let content = new StreamContent(new Flow.OwnedReadStream(source, fun () -> try original.Dispose() finally close ()))
        for header in original.Headers do content.Headers.TryAddWithoutValidation(header.Key, header.Value) |> ignore
        response.Content <- content
        return response
    }

    let isEligible (root: JsonElement) =
        if root.ValueKind <> JsonValueKind.Object then false
        else
            match root.TryGetProperty("model"), root.TryGetProperty("tools") with
            | (true, model), (true, tools) when model.ValueKind = JsonValueKind.String && tools.ValueKind = JsonValueKind.Array ->
                let choice = root.TryGetProperty("tool_choice")
                model.GetString().StartsWith("muse-code/", StringComparison.OrdinalIgnoreCase)
                && model.GetString().Length > "muse-code/".Length
                && tools.GetArrayLength() > 0
                && not (match choice with true, value when value.ValueKind = JsonValueKind.String -> value.GetString() = "none" | _ -> false)
            | _ -> false

    /// Host one lazily started private endpoint (0600 Unix socket on POSIX, capability-gated loopback TCP on Windows) for concurrent Forge callbacks.
    type CallbackHost(folder: string, ?ipcMode: OmpWorker.IpcMode) =
        let mode = defaultArg ipcMode (OmpWorker.defaultIpcMode ())
        let socketPath = Path.Combine(folder, "forge-callback.sock")
        let handlers = ConcurrentDictionary<string, HttpContext -> CancellationToken -> Task>(StringComparer.Ordinal)
        let startGate = new SemaphoreSlim(1, 1)
        let shutdown = new CancellationTokenSource()
        let mutable app: WebApplication option = None
        let mutable activeEndpoint = ""
        let mutable disposed = 0

        let dispatch (context: HttpContext) : Task =
            let path = context.Request.Path.Value
            if context.Request.Method <> "POST" || isNull path || path.Length <= 1 || path[0] <> '/' then
                context.Response.StatusCode <- 404
                Task.CompletedTask
            else
                let id = path.Substring(1)
                match handlers.TryGetValue(id) with
                | false, _ ->
                    context.Response.StatusCode <- 404
                    Task.CompletedTask
                | true, handler ->
                    task {
                        use linked = CancellationTokenSource.CreateLinkedTokenSource(shutdown.Token, context.RequestAborted)
                        try
                            do! handler context linked.Token
                        with
                        | :? OperationCanceledException when linked.IsCancellationRequested ->
                            context.Abort()
                        | error ->
                            let traceId = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id))).Substring(0, 16).ToLowerInvariant()
                            let code =
                                match error with
                                | :? InvalidDataException -> "invalid_data"
                                | :? HttpRequestException -> "upstream_transport"
                                | :? IOException -> "upstream_io"
                                | :? OperationCanceledException -> "upstream_timeout"
                                | _ -> "unexpected"
                            eprintfn "zproxy: forge callback id=%s code=%s" traceId code
                            if context.Response.HasStarted then context.Abort()
                            else
                                context.Response.Clear()
                                context.Response.StatusCode <- if code = "upstream_timeout" then 504 else 502
                                context.Response.ContentType <- "application/json"
                                do! context.Response.WriteAsync(
                                    "{\"error\":{\"message\":\"The Forge inference callback failed. It was not replayed.\",\"type\":\"upstream_error\"}}",
                                    linked.Token)
                    } :> Task

        let ensureStartedAsync (ct: CancellationToken) = task {
            ObjectDisposedException.ThrowIf(Volatile.Read(&disposed) <> 0, nameof CallbackHost)
            if app.IsNone then
                do! startGate.WaitAsync(ct)
                try
                    ObjectDisposedException.ThrowIf(Volatile.Read(&disposed) <> 0, nameof CallbackHost)
                    if app.IsNone then
                        match mode with
                        | OmpWorker.UnixDomainSocket ->
                            OmpWorker.createPrivateDirectory folder
                            if File.Exists(socketPath) then File.Delete(socketPath)
                        | OmpWorker.AuthenticatedLoopbackTcp -> ()
                        let builder =
                            WebApplication.CreateSlimBuilder(
                                WebApplicationOptions(ContentRootPath = AppContext.BaseDirectory, Args = [||]))
                        builder.Logging.ClearProviders() |> ignore
                        builder.WebHost.ConfigureKestrel(fun server ->
                            match mode with
                            | OmpWorker.UnixDomainSocket ->
                                server.ListenUnixSocket(socketPath, fun endpoint -> endpoint.Protocols <- HttpProtocols.Http1)
                            | OmpWorker.AuthenticatedLoopbackTcp ->
                                server.Listen(IPAddress.Loopback, 0, fun endpoint -> endpoint.Protocols <- HttpProtocols.Http1)) |> ignore
                        let server = builder.Build()
                        server.Run(RequestDelegate(dispatch))
                        let mutable started = false
                        try
                            do! server.StartAsync(ct)
                            started <- true
                            match mode with
                            | OmpWorker.UnixDomainSocket ->
                                if not (OperatingSystem.IsWindows()) then
                                    File.SetUnixFileMode(socketPath, UnixFileMode.UserRead ||| UnixFileMode.UserWrite)
                                activeEndpoint <- socketPath
                            | OmpWorker.AuthenticatedLoopbackTcp ->
                                let addresses = server.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()
                                let bound =
                                    if isNull addresses then None
                                    else
                                        addresses.Addresses
                                        |> Seq.tryPick (fun raw ->
                                            match Uri.TryCreate(raw, UriKind.Absolute) with
                                            | true, uri when uri.Port >= 1 && uri.Port <= 65535 -> Some $"tcp://127.0.0.1:{uri.Port}"
                                            | _ -> None)
                                match bound with
                                | Some endpoint -> activeEndpoint <- endpoint
                                | None -> raise (IOException("The Forge callback host did not report a bound loopback port."))
                            app <- Some server
                        with error ->
                            let captured = ExceptionDispatchInfo.Capture(error)
                            if started then
                                try
                                    use stopTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(3.0))
                                    do! server.StopAsync(stopTimeout.Token)
                                with _ -> ()
                            try do! server.DisposeAsync() with _ -> ()
                            match mode with
                            | OmpWorker.UnixDomainSocket ->
                                try if File.Exists(socketPath) then File.Delete(socketPath) with _ -> ()
                            | OmpWorker.AuthenticatedLoopbackTcp -> ()
                            activeEndpoint <- ""
                            captured.Throw()
                finally
                    startGate.Release() |> ignore
        }

        member _.SocketPath =
            if activeEndpoint <> "" then activeEndpoint
            else
                match mode with
                | OmpWorker.UnixDomainSocket -> socketPath
                | OmpWorker.AuthenticatedLoopbackTcp -> "tcp://127.0.0.1:0"

        member _.RegisterAsync(handler: HttpContext -> CancellationToken -> Task, ct: CancellationToken) : Task<struct (string * string * IDisposable)> = task {
            ObjectDisposedException.ThrowIf(Volatile.Read(&disposed) <> 0, nameof CallbackHost)
            do! ensureStartedAsync ct
            ObjectDisposedException.ThrowIf(Volatile.Read(&disposed) <> 0, nameof CallbackHost)
            let correlation = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant()
            handlers[correlation] <- handler
            if Volatile.Read(&disposed) <> 0 then
                handlers.TryRemove(correlation) |> ignore
                raise (ObjectDisposedException(nameof CallbackHost))
            let mutable removed = 0
            let registration =
                { new IDisposable with
                    member _.Dispose() =
                        if Interlocked.Exchange(&removed, 1) = 0 then
                            handlers.TryRemove(correlation) |> ignore }
            return struct (activeEndpoint, correlation, registration)
        }

        interface IAsyncDisposable with
            member _.DisposeAsync() = ValueTask(task {
                if Interlocked.Exchange(&disposed, 1) = 0 then
                    shutdown.Cancel()
                    handlers.Clear()
                    do! startGate.WaitAsync()
                    try
                        match app with
                        | Some server ->
                            app <- None
                            try
                                use stopTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(3.0))
                                do! server.StopAsync(stopTimeout.Token)
                            with _ -> ()
                            try do! server.DisposeAsync() with _ -> ()
                        | None -> ()
                        activeEndpoint <- ""
                        match mode with
                        | OmpWorker.UnixDomainSocket ->
                            try if File.Exists(socketPath) then File.Delete(socketPath) with _ -> ()
                        | OmpWorker.AuthenticatedLoopbackTcp -> ()
                    finally
                        startGate.Release() |> ignore
                        startGate.Dispose()
                        shutdown.Dispose()
            })

    let createPlugin (worker: OmpWorker.Worker) (host: CallbackHost) (maxRequestBytes: int64) : IProxyPlugin =
        { new IProxyPlugin with
            member _.Wrap(next) = fun request ct -> task {
                if request.Content = null || Contracts.requestPath request <> "/v1/chat/completions" then
                    return! next request ct
                else
                    let original = request.Content
                    let! input = original.ReadAsStreamAsync(ct)
                    let capture = new RequestCapture(input, worker.Folder, maxRequestBytes)
                    let buffer = Array.zeroCreate<byte> 16384
                    let mutable reading = true
                    try
                        while reading do
                            let! count = capture.ReadAsync(buffer.AsMemory(), ct)
                            if count = 0 then reading <- false
                    with error ->
                        capture.Dispose()
                        original.Dispose()
                        raise error
                    let source = capture.OpenRead()
                    let! eligible = task {
                        try
                            use! document = JsonDocument.ParseAsync(source, cancellationToken = ct)
                            return isEligible document.RootElement
                        with :? JsonException -> return false
                    }
                    source.Position <- 0L
                    if not eligible then
                        let content = new StreamContent(new Flow.BorrowedStream(source))
                        for header in original.Headers do content.Headers.TryAddWithoutValidation(header.Key, header.Value) |> ignore
                        request.Content <- content
                        try
                            let! response = next request ct
                            return! ownResponse response (fun () -> source.Dispose(); capture.Dispose(); original.Dispose()) ct
                        with error ->
                            source.Dispose()
                            capture.Dispose()
                            original.Dispose()
                            return raise error
                    else
                        try
                            let callback (context: HttpContext) (callbackCt: CancellationToken) : Task = task {
                                use attempt = new HttpRequestMessage(HttpMethod.Post, request.RequestUri)
                                for header in request.Headers do attempt.Headers.TryAddWithoutValidation(header.Key, header.Value) |> ignore
                                attempt.Content <- new StreamContent(new Flow.BorrowedStream(context.Request.Body))
                                attempt.Content.Headers.ContentType <- System.Net.Http.Headers.MediaTypeHeaderValue("application/json")
                                use linked = CancellationTokenSource.CreateLinkedTokenSource(ct, callbackCt)
                                use! response = next attempt linked.Token
                                context.Response.StatusCode <- int response.StatusCode
                                for name, value in HttpUtils.responseHeaders response do context.Response.Headers.Append(name, value)
                                do! response.Content.CopyToAsync(context.Response.Body, linked.Token)
                            }
                            let! struct (endpoint, correlation, registration) = host.RegisterAsync(callback, ct)
                            use _ = registration
                            let write (stream: Stream) (token: CancellationToken) = source.CopyToAsync(stream, token)
                            let! response, _ =
                                worker.SendAsync(
                                    "/forge",
                                    [ "Content-Type", "application/json"
                                      "X-Zproxy-Forge-Socket", endpoint
                                      "X-Zproxy-Forge-Id", correlation ],
                                    write,
                                    ct)
                            return response
                        finally
                            source.Dispose()
                            capture.Dispose()
                            original.Dispose()
            } }
