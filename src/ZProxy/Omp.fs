namespace ZProxy

open System
open System.Buffers.Binary
open System.IO
open System.Net.Http
open System.Runtime.ExceptionServices
open System.Text
open System.Text.Json
open System.Threading
open System.Threading.Tasks

/// Compose the optional workers. Ordinary proxy requests do not load Bun or OMP.
module Omp =
    [<Literal>]
    let MaxRequestBytes = 64L * 1024L * 1024L

    let private captureKey = HttpRequestOptionsKey<OmpForge.RequestCapture>("zproxy.omp.request")

    let forgeEligible (root: JsonElement) = OmpForge.isEligible root

    let defaultBunExecutable (directory: string) =
        let binDir = Path.Combine(directory, "bin")
        if OperatingSystem.IsWindows() then
            let exe = Path.Combine(binDir, "bun.exe")
            if File.Exists(exe) then exe
            else
                let plain = Path.Combine(binDir, "bun")
                if File.Exists(plain) then plain else exe
        else
            Path.Combine(binDir, "bun")

    let private requestPlugin (worker: OmpWorker.Worker) =
        { new IProxyPlugin with
            member _.Wrap(next) = fun request ct -> task {
                let original = request.Content
                if original = null then return! next request ct
                else
                    if original.Headers.ContentLength.HasValue && original.Headers.ContentLength.Value > MaxRequestBytes then
                        raise (InvalidDataException("The OMP request exceeds 64 MiB."))
                    let mutable captured: OmpForge.RequestCapture option = None
                    let close () =
                        captured |> Option.iter _.Dispose()
                        original.Dispose()
                    try
                        let! source = original.ReadAsStreamAsync(ct)
                        let capture = new OmpForge.RequestCapture(source, worker.Folder, MaxRequestBytes)
                        captured <- Some capture
                        let content = new StreamContent(new Flow.BorrowedStream(capture))
                        for header in original.Headers do
                            if not (header.Key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)) then
                                content.Headers.TryAddWithoutValidation(header.Key, header.Value) |> ignore
                        request.Content <- content
                        request.Options.Set(captureKey, capture)
                        let! response = next request ct
                        try return! OmpForge.ownResponse response close ct
                        with error ->
                            response.Dispose()
                            return raise error
                    with error ->
                        close ()
                        return raise error
            } }

    let private decoder (worker: OmpWorker.Worker) =
        { new IResponseDecoder with
            member _.Id = "omp-response"
            member _.Version = 2
            member _.Decode(request, metadata, raw, ct) = task {
                let capture =
                    match request.Options.TryGetValue(captureKey) with
                    | true, value -> value
                    | _ -> raise (InvalidDataException("The OMP decoder has no request context."))
                try
                    let! length = capture.WaitAsync(ct)
                    let envelope = OmpMetadata.envelope (Contracts.requestPath request) length metadata raw
                    let write (stream: Stream) (token: CancellationToken) : Task = task {
                        let prefix = Array.zeroCreate<byte> 4
                        BinaryPrimitives.WriteUInt32BigEndian(prefix.AsSpan(), uint32 envelope.Length)
                        do! stream.WriteAsync(prefix.AsMemory(), token)
                        do! stream.WriteAsync(envelope.AsMemory(), token)
                        use input = capture.OpenRead()
                        do! input.CopyToAsync(stream, 16384, token)
                        do! raw.Content.CopyToAsync(stream, token)
                    }
                    let! response, _ = worker.SendAsync("/decode", [ "Content-Type", "application/octet-stream" ], write, ct)
                    try return! OmpForge.ownResponse response raw.Dispose ct
                    with error ->
                        response.Dispose()
                        return raise error
                with error ->
                    raw.Dispose()
                    return raise error
            } }

    let private remoteHandler (worker: OmpWorker.Worker) : RemoteHandler =
        fun identity request ct -> task {
            let nickname = Convert.ToBase64String(Encoding.UTF8.GetBytes(identity.Nickname)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
            let headers = HttpUtils.requestHeaders request @
                          [ "X-Zproxy-User-Id", identity.Id; "X-Zproxy-User-Nickname", nickname ]
            let write (stream: Stream) (token: CancellationToken) =
                if request.Content = null then Task.CompletedTask
                else request.Content.CopyToAsync(stream, token)
            let! response, received = worker.SendAsync(Contracts.requestPath request, headers, write, ct)
            try
                let markers = received |> List.filter (fun (name, _) -> name.Equals("X-Zproxy-Decode", StringComparison.OrdinalIgnoreCase))
                let! metadata = task {
                    match markers with
                    | [] ->
                        let streaming = response.Content.Headers.ContentType <> null && response.Content.Headers.ContentType.MediaType = "text/event-stream"
                        return Contracts.identity(Guid.NewGuid().ToString("N"), streaming)
                    | [ _, "1" ] ->
                        let! body = response.Content.ReadAsStreamAsync(ct)
                        return! OmpMetadata.readPrefix body ct
                    | _ -> return raise (InvalidDataException("Invalid OMP response marker."))
                }
                return ({ Response = response; Metadata = metadata }: Contracts.RemoteReply)
            with error ->
                response.Dispose()
                return raise error
        }

    let private runWorker (options: Options.OmpOptions) role (run: OmpWorker.Worker -> CancellationToken -> Task) (ct: CancellationToken) = task {
        let environment name fallback =
            let value = Environment.GetEnvironmentVariable(name)
            if String.IsNullOrWhiteSpace(value) then fallback else value
        let directory =
            if options.Directory <> "" then options.Directory
            else environment "ZPROXY_OMP_DIR" (Path.Combine(AppContext.BaseDirectory, "omp"))
        let bun =
            if options.Bun <> "" then options.Bun
            else environment "ZPROXY_BUN" (defaultBunExecutable directory)
        let worker = new OmpWorker.Worker({ options with Directory = directory; Bun = bun }, role)
        let egress = if role = "remote" then Some(new OmpEgress.RelayHost(worker.Folder)) else None
        let mutable failure: ExceptionDispatchInfo option = None
        try
            let! egressSocket = task {
                match egress with
                | Some relay ->
                    do! relay.StartAsync(ct)
                    return Some relay.SocketPath
                | None -> return None
            }
            do! worker.StartAsync(ct, ?egressSocket = egressSocket)
            use lifetime = CancellationTokenSource.CreateLinkedTokenSource(ct)
            let work = run worker lifetime.Token
            let! first = Task.WhenAny(work, worker.Completion)
            let failed = not ct.IsCancellationRequested && not (obj.ReferenceEquals(first, work))
            if failed then lifetime.Cancel()
            do! work
            if failed then raise (IOException("The OMP worker stopped unexpectedly."))
        with error ->
            failure <- Some(ExceptionDispatchInfo.Capture(error))
        try do! (worker :> IAsyncDisposable).DisposeAsync() with _ -> ()
        match egress with
        | Some relay -> try do! (relay :> IAsyncDisposable).DisposeAsync() with _ -> ()
        | None -> ()
        failure |> Option.iter _.Throw()
    }

    let runClient (options: Options.ClientOptions) ct =
        match options.Omp with
        | None -> Client.run options [] ct :> Task
        | Some plugin ->
            let runLocal (worker: OmpWorker.Worker) (token: CancellationToken) : Task = task {
                if worker.ForgePrepared then
                    let host = new OmpForge.CallbackHost(worker.Folder, worker.IpcMode)
                    let mutable failure: ExceptionDispatchInfo option = None
                    try
                        let plugins = [ OmpForge.createPlugin worker host MaxRequestBytes; requestPlugin worker ]
                        do! Client.runWithDecoders options plugins [ decoder worker ] token
                    with error ->
                        failure <- Some (ExceptionDispatchInfo.Capture(error))
                    do! (host :> IAsyncDisposable).DisposeAsync()
                    failure |> Option.iter _.Throw()
                else
                    do! Client.runWithDecoders options [ requestPlugin worker ] [ decoder worker ] token
            }
            runWorker plugin "local" runLocal ct

    /// One bounded read of the remote routing snapshot over the same private
    /// socket as completions. Every failure mode yields `None`, so a disabled
    /// or broken plugin never turns into a wrong number on the routing page.
    let private routingSource (worker: OmpWorker.Worker) (ct: CancellationToken) = task {
        try
            // Read the sanitized operational snapshot over the 0600 private socket.
            // The management server exposes this payload on /api/routing; `/status`
            // remains available for compact aggregate projections.
            let! reply, _ = worker.SendAsync("GET", "/admin-status", [], (fun _ _ -> Task.CompletedTask), ct)
            use reply = reply
            if not reply.IsSuccessStatusCode then return None
            else
                use! stream = reply.Content.ReadAsStreamAsync(ct)
                use body = new System.IO.MemoryStream(16384)
                let chunk = Array.zeroCreate<byte> 8192
                let mutable total = 0
                let mutable overflow = false
                let mutable reading = true
                while reading do
                    let! read = stream.ReadAsync(Memory<byte>(chunk, 0, chunk.Length), ct)
                    if read = 0 then reading <- false
                    else
                        total <- total + read
                        if total > 524288 then
                            // Stop at the first byte past the limit. The rest of the
                            // reply is discarded with the response, never buffered.
                            overflow <- true
                            reading <- false
                        else body.Write(chunk, 0, read)
                let text = if overflow then "" else System.Text.Encoding.UTF8.GetString(body.GetBuffer(), 0, int body.Length).Trim()
                if text.Length = 0 || not (text.StartsWith("{", StringComparison.Ordinal)) then
                    return None
                else
                    // Only a JSON object that states its own availability is data.
                    // An HTML error page or a truncated body is a failed read.
                    use document = JsonDocument.Parse(text, JsonDocumentOptions(MaxDepth = 32))
                    if document.RootElement.ValueKind <> JsonValueKind.Object then return None
                    else
                        match document.RootElement.TryGetProperty("available") with
                        | true, value when value.ValueKind = JsonValueKind.True
                                           || value.ValueKind = JsonValueKind.False -> return Some text
                        | _ -> return None
        with
        | :? OperationCanceledException when ct.IsCancellationRequested -> return raise (OperationCanceledException ct)
        | _ -> return None
    }

    let runServer (options: Options.ServerOptions) ct =
        match options.Omp with
        | None -> Server.run options ct :> Task
        | Some plugin -> runWorker plugin "remote" (fun worker token ->
            Server.runWithRouting options (remoteHandler worker) (Some(routingSource worker)) token :> Task) ct
