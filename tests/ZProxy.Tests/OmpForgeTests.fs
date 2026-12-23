namespace ZProxy.Tests

open System
open System.Collections.Concurrent
open System.IO
open System.Net
open System.Net.Http
open System.Net.Sockets
open System.Text
open System.Text.Json
open System.Text.RegularExpressions
open System.Threading
open System.Threading.Tasks
open Microsoft.AspNetCore.Http
open Xunit
open ZProxy

module OmpForgeTests =
    type private ProbeStream(payload: byte[]) =
        inherit Stream()
        let mutable position = 0
        let mutable syncReads = 0
        let mutable arrayAsyncReads = 0
        let mutable memoryAsyncReads = 0
        let mutable lastToken = CancellationToken.None
        let mutable disposed = 0

        member _.SyncReads = Volatile.Read(&syncReads)
        member _.ArrayAsyncReads = Volatile.Read(&arrayAsyncReads)
        member _.MemoryAsyncReads = Volatile.Read(&memoryAsyncReads)
        member _.LastToken = lastToken
        member _.DisposedCount = Volatile.Read(&disposed)

        override _.CanRead = true
        override _.CanWrite = false
        override _.CanSeek = false
        override _.Length = raise (NotSupportedException())
        override _.Position with get () = raise (NotSupportedException()) and set _ = raise (NotSupportedException())
        override _.Flush() = ()
        override _.Seek(_, _) = raise (NotSupportedException())
        override _.SetLength(_) = raise (NotSupportedException())
        override _.Write(_, _, _) = raise (NotSupportedException())

        override _.Read(buffer: byte[], offset: int, count: int) =
            Interlocked.Increment(&syncReads) |> ignore
            let available = min count (payload.Length - position)
            if available > 0 then
                Array.Copy(payload, position, buffer, offset, available)
                position <- position + available
            available

        override _.ReadAsync(buffer: byte[], offset: int, count: int, ct: CancellationToken) = task {
            Interlocked.Increment(&arrayAsyncReads) |> ignore
            lastToken <- ct
            ct.ThrowIfCancellationRequested()
            let available = min count (payload.Length - position)
            if available > 0 then
                Array.Copy(payload, position, buffer, offset, available)
                position <- position + available
            return available
        }

        override _.ReadAsync(buffer: Memory<byte>, ct: CancellationToken) = ValueTask<int>(task {
            Interlocked.Increment(&memoryAsyncReads) |> ignore
            lastToken <- ct
            ct.ThrowIfCancellationRequested()
            let available = min buffer.Length (payload.Length - position)
            if available > 0 then
                payload.AsSpan(position, available).CopyTo(buffer.Span)
                position <- position + available
            return available
        })

        override _.Dispose(disposing) =
            if disposing then Interlocked.Increment(&disposed) |> ignore
            base.Dispose(disposing)

    let private withTempFolder (work: string -> Task) = task {
        // Keep the path short so macOS (104B) and Linux (108B) sun_path stay well within bounds.
        let folder = Path.Combine(OmpWorker.shortTempRoot (), "zpf-t-" + Guid.NewGuid().ToString("N").Substring(0, 10))
        OmpWorker.createPrivateDirectory folder
        try
            do! work folder
        finally
            OmpWorker.deleteDirectoryBestEffort folder
    }

    let private createUnixClient (socketPath: string) =
        let handler =
            new SocketsHttpHandler(
                UseProxy = false,
                AllowAutoRedirect = false,
                ConnectCallback = Func<_, _, _>(fun _ ct -> ValueTask<Stream>(task {
                    let socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified)
                    try
                        do! socket.ConnectAsync(UnixDomainSocketEndPoint(socketPath), ct)
                        return new NetworkStream(socket, ownsSocket = true) :> Stream
                    with error ->
                        socket.Dispose()
                        return raise error
                })))
        new HttpClient(handler, true, BaseAddress = Uri("http://localhost"), Timeout = TimeSpan.FromSeconds(10.0))

    let private createLoopbackClient (endpointSpec: string) =
        match OmpWorker.tryParseLoopbackTcp endpointSpec with
        | None -> failwith $"Expected tcp://127.0.0.1:<port>, got '{endpointSpec}'"
        | Some endpoint ->
            let handler = new SocketsHttpHandler(UseProxy = false, AllowAutoRedirect = false)
            new HttpClient(handler, true, BaseAddress = Uri($"http://127.0.0.1:{endpoint.Port}"), Timeout = TimeSpan.FromSeconds(10.0))

    let private sendIpc (client: HttpClient) (method: HttpMethod) (path: string) (body: string option) (ct: CancellationToken) = task {
        use request = new HttpRequestMessage(method, path)
        request.Version <- HttpVersion.Version11
        request.VersionPolicy <- HttpVersionPolicy.RequestVersionExact
        request.Headers.ConnectionClose <- Nullable(true)
        match body with
        | Some text -> request.Content <- new StringContent(text, Encoding.UTF8, "application/json")
        | None -> ()
        return! client.SendAsync(request, ct)
    }

    let private noopHandler : HttpContext -> CancellationToken -> Task =
        fun context _ ->
            context.Response.StatusCode <- 204
            Task.CompletedTask

    let private disposeHost (host: OmpForge.CallbackHost) =
        (host :> IAsyncDisposable).DisposeAsync().AsTask()

    [<Fact>]
    let ``OwnedReadStream forwards reads, tokens, rejects unsupported operations, and closes once under concurrency`` () = task {
        let payload = Encoding.UTF8.GetBytes("alpha-beta-gamma-delta")
        use source = new ProbeStream(payload)
        let mutable closes = 0
        let stream = new Flow.OwnedReadStream(source, fun () -> Interlocked.Increment(&closes) |> ignore)

        Assert.True(stream.CanRead)
        Assert.False(stream.CanWrite)
        Assert.False(stream.CanSeek)
        stream.Flush()

        let unsupported : (string * (unit -> unit)) list =
            [ "Seek", fun () -> stream.Seek(0L, SeekOrigin.Begin) |> ignore
              "SetLength", fun () -> stream.SetLength(0L)
              "Write", fun () -> stream.Write([| 1uy |], 0, 1)
              "Length", fun () -> stream.Length |> ignore
              "Position.get", fun () -> stream.Position |> ignore
              "Position.set", fun () -> stream.Position <- 0L ]

        for _, operation in unsupported do
            Assert.Throws<NotSupportedException>(Action(operation)) |> ignore

        let collected = Array.zeroCreate<byte> (payload.Length + 4)
        let first = stream.Read(collected, 2, 6)
        Assert.Equal(6, first)
        Assert.Equal(1, source.SyncReads)

        use memoryCts = new CancellationTokenSource()
        let! second = stream.ReadAsync(collected.AsMemory(8, 5), memoryCts.Token)
        Assert.Equal(5, second)
        Assert.Equal(1, source.MemoryAsyncReads)
        Assert.Equal(memoryCts.Token, source.LastToken)

        use arrayCts = new CancellationTokenSource()
        let! third = stream.ReadAsync(collected, 13, payload.Length - 11, arrayCts.Token)
        Assert.Equal(payload.Length - 11, third)
        Assert.Equal(1, source.ArrayAsyncReads)
        Assert.Equal(arrayCts.Token, source.LastToken)

        let! eof = stream.ReadAsync(Memory<byte>(Array.zeroCreate<byte> 8), CancellationToken.None)
        Assert.Equal(0, eof)
        Assert.Equal<byte>(payload, collected.AsSpan(2, payload.Length).ToArray())

        use canceled = new CancellationTokenSource()
        canceled.Cancel()
        let! _ = Assert.ThrowsAnyAsync<OperationCanceledException>(fun () ->
            stream.ReadAsync(Memory<byte>(Array.zeroCreate<byte> 4), canceled.Token).AsTask() :> Task)
        Assert.Equal(0, Volatile.Read(&closes))

        use gate = new ManualResetEventSlim(false)
        let workers =
            Array.init 16 (fun _ ->
                Task.Run(fun () ->
                    gate.Wait()
                    stream.Dispose()))
        gate.Set()
        do! Task.WhenAll(workers)
        stream.Dispose()
        do! stream.DisposeAsync().AsTask()

        Assert.Equal(1, Volatile.Read(&closes))
        Assert.Equal(0, source.DisposedCount)
    }

    let private flipAsciiCase (value: string) =
        String(value.ToCharArray() |> Array.map (fun ch ->
            if ch >= 'a' && ch <= 'z' then Char.ToUpperInvariant(ch)
            elif ch >= 'A' && ch <= 'Z' then Char.ToLowerInvariant(ch)
            else ch))

    [<Fact>]
    let ``CallbackHost returns a diagnosable failure without replaying or exposing the exception`` () = task {
        if not (OperatingSystem.IsWindows()) then
            do! withTempFolder (fun folder -> task {
                let host = new OmpForge.CallbackHost(folder, OmpWorker.UnixDomainSocket)
                let mutable calls = 0
                let fail (_: Microsoft.AspNetCore.Http.HttpContext) (_: CancellationToken) =
                    calls <- calls + 1
                    Task.FromException(InvalidDataException("private upstream fixture"))
                use deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15.0))
                try
                    let! struct (socketPath, correlationId, registration) = host.RegisterAsync(fail, deadline.Token)
                    use _ = registration
                    use client = createUnixClient socketPath
                    use! response = sendIpc client HttpMethod.Post ("/" + correlationId) (Some "{}") deadline.Token
                    Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode)
                    Assert.Equal("application/json", response.Content.Headers.ContentType.MediaType)
                    let! body = response.Content.ReadAsStringAsync(deadline.Token)
                    Assert.Contains("It was not replayed.", body)
                    Assert.DoesNotContain("private upstream fixture", body)
                    Assert.Equal(1, calls)
                finally
                    (disposeHost host).GetAwaiter().GetResult()
            })
    }

    [<Fact>]
    let ``CallbackHost starts lazily, shares one 0600 socket under concurrent registrations, and disposes cleanly when unused`` () = task {
        if not (OperatingSystem.IsWindows()) then
            do! withTempFolder (fun folder -> task {
                let host = new OmpForge.CallbackHost(folder, OmpWorker.UnixDomainSocket)
                Assert.Empty(Directory.GetFileSystemEntries(folder))

                do! disposeHost host
                do! disposeHost host
                Assert.Empty(Directory.GetFileSystemEntries(folder))

                let! _ = Assert.ThrowsAsync<ObjectDisposedException>(fun () ->
                    host.RegisterAsync(noopHandler, CancellationToken.None) :> Task)
                ()
            })

            do! withTempFolder (fun folder -> task {
                use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15.0))
                let host = new OmpForge.CallbackHost(folder, OmpWorker.UnixDomainSocket)
                try
                    use canceled = new CancellationTokenSource()
                    canceled.Cancel()
                    let! _ = Assert.ThrowsAnyAsync<OperationCanceledException>(fun () ->
                        host.RegisterAsync(noopHandler, canceled.Token) :> Task)
                    Assert.Empty(Directory.GetFileSystemEntries(folder))

                    let! struct (socketPath, correlationId, registration) = host.RegisterAsync(noopHandler, timeout.Token)
                    try
                        Assert.True(File.Exists(socketPath))
                        Assert.Matches("^[0-9a-fA-F]{32,}$", correlationId)
                        use client = createUnixClient socketPath
                        use! response = sendIpc client HttpMethod.Post ("/" + correlationId) (Some "{}") timeout.Token
                        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode)
                    finally
                        registration.Dispose()
                finally
                    (disposeHost host).GetAwaiter().GetResult()
            })

            do! withTempFolder (fun folder -> task {
                use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15.0))
                let host = new OmpForge.CallbackHost(folder, OmpWorker.UnixDomainSocket)
                try
                    Assert.Empty(Directory.GetFileSystemEntries(folder))

                    let! results =
                        Task.WhenAll(Array.init 8 (fun _ -> host.RegisterAsync(noopHandler, timeout.Token)))
                    try
                        let paths = results |> Array.map (fun struct (socketPath, _, _) -> socketPath)
                        let ids = results |> Array.map (fun struct (_, correlationId, _) -> correlationId)

                        let distinctPaths = paths |> Array.distinct
                        let socketPath = Assert.Single(distinctPaths)
                        Assert.Equal(Path.GetFullPath(folder), Path.GetFullPath(Path.GetDirectoryName(socketPath)))
                        Assert.True(File.Exists(socketPath))

                        let socketEntries = Directory.GetFileSystemEntries(folder)
                        Assert.Single(socketEntries) |> ignore

                        let mode = File.GetUnixFileMode(socketPath)
                        Assert.Equal(UnixFileMode.UserRead ||| UnixFileMode.UserWrite, mode)

                        Assert.Equal(8, (ids |> Array.distinct).Length)
                        for correlationId in ids do
                            Assert.Matches("^[0-9a-fA-F]{32,}$", correlationId)
                    finally
                        for struct (_, _, registration) in results do
                            registration.Dispose()

                    let struct (socketPath, _, _) = results.[0]
                    do! disposeHost host
                    do! disposeHost host
                    Assert.False(File.Exists(socketPath))

                    let! _ = Assert.ThrowsAsync<ObjectDisposedException>(fun () ->
                        host.RegisterAsync(noopHandler, timeout.Token) :> Task)
                    ()
                finally
                    (disposeHost host).GetAwaiter().GetResult()
            })
    }

    [<Fact>]
    let ``CallbackHost isolates concurrent routes and rejects invalid methods, unknown paths, and replayed ids`` () = task {
        if not (OperatingSystem.IsWindows()) then
            do! withTempFolder (fun folder -> task {
                use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15.0))
                let host = new OmpForge.CallbackHost(folder, OmpWorker.UnixDomainSocket)
                try
                    let enteredA = TaskCompletionSource<unit>(TaskCreationOptions.RunContinuationsAsynchronously)
                    let enteredB = TaskCompletionSource<unit>(TaskCreationOptions.RunContinuationsAsynchronously)
                    let mutable callsA = 0
                    let mutable callsB = 0
                    let seenBodies = ConcurrentDictionary<string, string>()

                    let makeHandler (name: string) (status: int) (increment: unit -> int)
                                    (selfEntered: TaskCompletionSource<unit>) (peerEntered: TaskCompletionSource<unit>) =
                        fun (context: HttpContext) (ct: CancellationToken) -> (task {
                            let callNumber = increment ()
                            use reader = new StreamReader(context.Request.Body, Encoding.UTF8)
                            let! body = reader.ReadToEndAsync(ct)
                            seenBodies[$"{name}-{callNumber}"] <- body
                            selfEntered.TrySetResult(()) |> ignore
                            if callNumber = 1 then
                                do! peerEntered.Task.WaitAsync(TimeSpan.FromSeconds(5.0), ct)
                            context.Response.StatusCode <- status
                            context.Response.ContentType <- "text/plain; charset=utf-8"
                            context.Response.Headers["X-Route-Name"] <- name
                            do! context.Response.WriteAsync($"{name}:{body}", ct)
                        } :> Task)

                    let handlerA = makeHandler "A" 200 (fun () -> Interlocked.Increment(&callsA)) enteredA enteredB
                    let handlerB = makeHandler "B" 202 (fun () -> Interlocked.Increment(&callsB)) enteredB enteredA

                    let! struct (socketA, idA, regA) = host.RegisterAsync(handlerA, timeout.Token)
                    let! struct (socketB, idB, regB) = host.RegisterAsync(handlerB, timeout.Token)
                    Assert.Equal(socketA, socketB)
                    Assert.NotEqual<string>(idA, idB)

                    use client = createUnixClient socketA
                    let payloadA = "alpha-" + String('a', 4096)
                    let payloadB = "beta-" + String('b', 4096)

                    let taskA = sendIpc client HttpMethod.Post ("/" + idA) (Some payloadA) timeout.Token
                    let taskB = sendIpc client HttpMethod.Post ("/" + idB) (Some payloadB) timeout.Token
                    use! respA = taskA
                    use! respB = taskB

                    Assert.Equal(HttpStatusCode.OK, respA.StatusCode)
                    Assert.Equal(HttpStatusCode.Accepted, respB.StatusCode)
                    Assert.Equal("A", respA.Headers.GetValues("X-Route-Name") |> Seq.exactlyOne)
                    Assert.Equal("B", respB.Headers.GetValues("X-Route-Name") |> Seq.exactlyOne)
                    let! replyA = respA.Content.ReadAsStringAsync(timeout.Token)
                    let! replyB = respB.Content.ReadAsStringAsync(timeout.Token)
                    Assert.Equal("A:" + payloadA, replyA)
                    Assert.Equal("B:" + payloadB, replyB)
                    Assert.Equal(payloadA, seenBodies["A-1"])
                    Assert.Equal(payloadB, seenBodies["B-1"])
                    Assert.Equal(1, Volatile.Read(&callsA))
                    Assert.Equal(1, Volatile.Read(&callsB))

                    regA.Dispose()
                    regA.Dispose()

                    let flippedIdB = flipAsciiCase idB
                    let rejections : (HttpMethod * string * string option) list =
                        [ HttpMethod.Get, "/" + idB, None
                          HttpMethod.Put, "/" + idB, Some "{}"
                          HttpMethod.Delete, "/" + idB, None
                          HttpMethod.Head, "/" + idB, None
                          HttpMethod.Post, "/", Some "{}"
                          HttpMethod.Post, "/unknown-00000000000000000000000000000000", Some "{}"
                          HttpMethod.Post, "/" + idB + "/extra", Some "{}"
                          HttpMethod.Post, "/" + idA, Some "{\"replay\":true}" ]
                        @ (if flippedIdB <> idB then [ HttpMethod.Post, "/" + flippedIdB, Some "{}" ] else [])

                    for method, path, body in rejections do
                        use! rejected = sendIpc client method path body timeout.Token
                        Assert.Equal(HttpStatusCode.NotFound, rejected.StatusCode)

                    Assert.Equal(1, Volatile.Read(&callsA))
                    Assert.Equal(1, Volatile.Read(&callsB))

                    use! respB2 = sendIpc client HttpMethod.Post ("/" + idB) (Some "still-alive") timeout.Token
                    Assert.Equal(HttpStatusCode.Accepted, respB2.StatusCode)
                    let! replyB2 = respB2.Content.ReadAsStringAsync(timeout.Token)
                    Assert.Equal("B:still-alive", replyB2)
                    Assert.Equal(2, Volatile.Read(&callsB))

                    regB.Dispose()
                    use! respBAfter = sendIpc client HttpMethod.Post ("/" + idB) (Some "gone") timeout.Token
                    Assert.Equal(HttpStatusCode.NotFound, respBAfter.StatusCode)
                    Assert.Equal(2, Volatile.Read(&callsB))
                finally
                    (disposeHost host).GetAwaiter().GetResult()
            })
    }

    [<Fact>]
    let ``CallbackHost disposal cancels in-flight callbacks and removes its socket`` () = task {
        if not (OperatingSystem.IsWindows()) then
            do! withTempFolder (fun folder -> task {
                use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15.0))
                let host = new OmpForge.CallbackHost(folder, OmpWorker.UnixDomainSocket)
                let entered = TaskCompletionSource<unit>(TaskCreationOptions.RunContinuationsAsynchronously)
                let observedCancel = TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously)

                let handler (context: HttpContext) (ct: CancellationToken) : Task = (task {
                    entered.TrySetResult(()) |> ignore
                    try
                        do! Task.Delay(Timeout.InfiniteTimeSpan, ct)
                        observedCancel.TrySetResult(false) |> ignore
                    with :? OperationCanceledException ->
                        observedCancel.TrySetResult(true) |> ignore
                    context.Response.StatusCode <- 499
                } :> Task)

                let! struct (socketPath, correlationId, registration) = host.RegisterAsync(handler, timeout.Token)
                use client = createUnixClient socketPath
                let pending = sendIpc client HttpMethod.Post ("/" + correlationId) (Some "{}") timeout.Token

                do! entered.Task.WaitAsync(TimeSpan.FromSeconds(5.0), timeout.Token)
                do! (disposeHost host).WaitAsync(TimeSpan.FromSeconds(8.0), timeout.Token)

                let! wasCanceled = observedCancel.Task.WaitAsync(TimeSpan.FromSeconds(3.0), timeout.Token)
                Assert.True(wasCanceled)
                Assert.False(File.Exists(socketPath))

                try
                    use! response = pending.WaitAsync(TimeSpan.FromSeconds(3.0), timeout.Token)
                    Assert.NotEqual(HttpStatusCode.OK, response.StatusCode)
                with
                | :? HttpRequestException
                | :? IOException
                | :? OperationCanceledException -> ()

                registration.Dispose()
            })
    }

    [<Fact>]
    let ``CallbackHost LoopbackTcp mode shares one ephemeral port, isolates routes, masks failures, and disposes cleanly`` () = task {
        do! withTempFolder (fun folder -> task {
            use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15.0))
            let host = new OmpForge.CallbackHost(folder, OmpWorker.AuthenticatedLoopbackTcp)
            try
                Assert.Empty(Directory.GetFileSystemEntries(folder))
                let! results = Task.WhenAll(Array.init 8 (fun _ -> host.RegisterAsync(noopHandler, timeout.Token)))
                let endpoints = results |> Array.map (fun struct (ep, _, _) -> ep) |> Array.distinct
                let endpoint = Assert.Single(endpoints)
                Assert.StartsWith("tcp://127.0.0.1:", endpoint, StringComparison.Ordinal)
                Assert.True((OmpWorker.tryParseLoopbackTcp endpoint).IsSome)
                Assert.Empty(Directory.GetFileSystemEntries(folder))

                use client = createLoopbackClient endpoint
                for struct (_, correlationId, registration) in results do
                    use! ok = sendIpc client HttpMethod.Post ("/" + correlationId) (Some "{}") timeout.Token
                    Assert.Equal(HttpStatusCode.NoContent, ok.StatusCode)
                    registration.Dispose()
                    use! revoked = sendIpc client HttpMethod.Post ("/" + correlationId) (Some "{}") timeout.Token
                    Assert.Equal(HttpStatusCode.NotFound, revoked.StatusCode)

                let! struct (_, failId, failReg) =
                    host.RegisterAsync((fun _ _ -> Task.FromException(InvalidDataException("secret-upstream-detail"))), timeout.Token)
                use _ = failReg
                use! masked = sendIpc client HttpMethod.Post ("/" + failId) (Some "{}") timeout.Token
                Assert.Equal(HttpStatusCode.BadGateway, masked.StatusCode)
                let! maskedBody = masked.Content.ReadAsStringAsync(timeout.Token)
                Assert.Contains("It was not replayed.", maskedBody)
                Assert.DoesNotContain("secret-upstream-detail", maskedBody)
            finally
                (disposeHost host).GetAwaiter().GetResult()
        })
    }

    [<Fact>]
    let ``RequestCapture streams and reads delete-on-close files across platforms`` () = task {
        do! withTempFolder (fun folder -> task {
            use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10.0))
            let payload = Encoding.UTF8.GetBytes("{\"model\":\"muse-code/test\",\"tools\":[{}]}")
            use source = new MemoryStream(payload)
            let capture = new OmpForge.RequestCapture(source, folder, 1024L * 1024L)
            try
                let buffer = Array.zeroCreate<byte> 16
                use sink = new MemoryStream()
                let mutable reading = true
                while reading do
                    let! count = capture.ReadAsync(buffer.AsMemory(), timeout.Token)
                    if count = 0 then reading <- false
                    else sink.Write(buffer, 0, count)
                let! recordedLen = capture.WaitAsync(timeout.Token)
                Assert.Equal(int64 payload.Length, recordedLen)
                Assert.Equal<byte>(payload, sink.ToArray())
                use reopened = capture.OpenRead()
                use verify = new MemoryStream()
                do! reopened.CopyToAsync(verify, timeout.Token)
                Assert.Equal<byte>(payload, verify.ToArray())
            finally
                capture.Dispose()
            Assert.Empty(Directory.GetFileSystemEntries(folder))
        })
    }

    [<Theory>]
    [<InlineData("mixed-case muse-code prefix with tools", """{"model":"MuSe-CoDe/x","tools":[{}]}""", true)>]
    [<InlineData("lowercase muse-code nested suffix", """{"model":"muse-code/v1/demo","tools":[{"type":"function"}]}""", true)>]
    [<InlineData("explicit tool_choice auto", """{"model":"muse-code/x","tools":[{}],"tool_choice":"auto"}""", true)>]
    [<InlineData("explicit tool_choice required", """{"model":"muse-code/x","tools":[{}],"tool_choice":"required"}""", true)>]
    [<InlineData("explicit tool_choice object", """{"model":"muse-code/x","tools":[{}],"tool_choice":{"type":"function","function":{"name":"f"}}}""", true)>]
    [<InlineData("null tool_choice allowed", """{"model":"muse-code/x","tools":[{}],"tool_choice":null}""", true)>]
    [<InlineData("bare muse-code/ prefix rejected", """{"model":"muse-code/","tools":[{}]}""", false)>]
    [<InlineData("bare uppercase MUSE-CODE/ rejected", """{"model":"MUSE-CODE/","tools":[{}]}""", false)>]
    [<InlineData("empty tools array rejected", """{"model":"muse-code/x","tools":[]}""", false)>]
    [<InlineData("missing tools rejected", """{"model":"muse-code/x"}""", false)>]
    [<InlineData("non-array tools rejected", """{"model":"muse-code/x","tools":{}}""", false)>]
    [<InlineData("tool_choice none rejected", """{"model":"muse-code/x","tools":[{}],"tool_choice":"none"}""", false)>]
    [<InlineData("non-muse model rejected", """{"model":"openai/gpt-4o","tools":[{}]}""", false)>]
    [<InlineData("lookalike prefix muse-coder/ rejected", """{"model":"muse-coder/x","tools":[{}]}""", false)>]
    [<InlineData("leading space before prefix rejected", """{"model":" muse-code/x","tools":[{}]}""", false)>]
    [<InlineData("non-string model rejected", """{"model":42,"tools":[{}]}""", false)>]
    [<InlineData("JSON array root rejected", """[]""", false)>]
    [<InlineData("JSON string root rejected", "\"muse-code/x\"", false)>]
    [<InlineData("JSON null root rejected", "null", false)>]
    [<InlineData("JSON number root rejected", "123", false)>]
    let ``OmpForge.isEligible and Omp.forgeEligible agree on every boundary case`` (_label: string) (json: string) (expected: bool) =
        use document = JsonDocument.Parse(json)
        let root = document.RootElement
        let direct = OmpForge.isEligible root
        let forwarded = Omp.forgeEligible root
        Assert.Equal(expected, direct)
        Assert.Equal(direct, forwarded)

    [<Fact>]
    let ``Program.helpText defaults stay derived from Options.defaults without stale max-streams 16`` () =
        let normalized = Program.helpText.Replace("\r\n", "\n")
        let allLines = normalized.Split('\n')
        let expectedDefaults =
            [ "--upload-window-log", string Options.defaults.UploadWindowLog
              "--download-window-log", string Options.defaults.DownloadWindowLog
              "--max-streams", string Options.defaults.MaxStreams
              "--stream-window-bytes", string Options.defaults.StreamWindowBytes ]

        for flag, expectedDefault in expectedDefaults do
            let matching = allLines |> Array.filter (fun line -> line.Contains(flag, StringComparison.Ordinal))
            let line = Assert.Single(matching)
            let matched = Regex.Match(line, @"default:\s*(\d+)")
            Assert.True(matched.Success, $"Expected a numeric default for {flag} on line: {line}")
            Assert.Equal(expectedDefault, matched.Groups.[1].Value)

        Assert.DoesNotContain("--max-streams N                   1..256; default: 16", normalized, StringComparison.Ordinal)
        Assert.False(
            Regex.IsMatch(normalized, @"--max-streams[^\n]*default:\s*16\b"),
            "Help text must not advertise the stale --max-streams default of 16.")
        Assert.Contains($"default: {Options.defaults.MaxStreams}", normalized, StringComparison.Ordinal)
        Assert.Contains("zproxy client", normalized, StringComparison.Ordinal)
        Assert.Contains("zproxy server", normalized, StringComparison.Ordinal)
