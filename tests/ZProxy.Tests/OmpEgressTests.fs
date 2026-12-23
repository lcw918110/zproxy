namespace ZProxy.Tests

open System
open System.IO
open System.Net
open System.Net.Http
open System.Net.Sockets
open System.Text
open System.Text.Json
open System.Threading
open System.Threading.Tasks
open Xunit
open ZProxy

module OmpEgressTests =
    type private RecordingHandler(responder: HttpRequestMessage -> CancellationToken -> Task<HttpResponseMessage>) =
        inherit HttpMessageHandler()
        let mutable lastRequest: HttpRequestMessage option = None
        let mutable lastBody: string = ""
        let mutable lastHeaders: (string * string) list = []

        member _.LastRequest = lastRequest
        member _.LastBody = lastBody
        member _.LastHeaders = lastHeaders

        override _.SendAsync(request: HttpRequestMessage, ct: CancellationToken) = task {
            lastRequest <- Some request
            lastHeaders <-
                [ for h in request.Headers do
                      for v in h.Value do yield h.Key, v
                  if not (isNull request.Content) then
                      for h in request.Content.Headers do
                          for v in h.Value do yield h.Key, v ]
            if not (isNull request.Content) then
                let! body = request.Content.ReadAsStringAsync(ct)
                lastBody <- body
            else
                lastBody <- ""
            return! responder request ct
        }

    let private unixClient (socketPath: string) =
        let handler = new SocketsHttpHandler()
        handler.ConnectCallback <- fun _ ct -> ValueTask<Stream>(task {
            let socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified)
            try
                do! socket.ConnectAsync(UnixDomainSocketEndPoint(socketPath), ct)
                return new NetworkStream(socket, ownsSocket = true) :> Stream
            with error ->
                socket.Dispose()
                return raise error
        })
        new HttpClient(handler, disposeHandler = true)

    let private tempFolder () =
        let path = Path.Combine(OmpWorker.shortTempRoot (), "zpx-eg-t-" + Guid.NewGuid().ToString("N").Substring(0, 10))
        OmpWorker.createPrivateDirectory path
        path

    [<Fact>]
    let ``Default handler enables H3, H2/H1.1 keep-alive, and raw encoding`` () =
        use handler = OmpEgress.createDefaultHandler ()
        Assert.Equal(DecompressionMethods.None, handler.AutomaticDecompression)
        Assert.False(handler.UseProxy)
        Assert.False(handler.UseCookies)
        Assert.False(handler.AllowAutoRedirect)
        Assert.True(handler.EnableMultipleHttp2Connections)
        Assert.True(handler.EnableMultipleHttp3Connections)
        Assert.Equal(HttpKeepAlivePingPolicy.Always, handler.KeepAlivePingPolicy)
        Assert.Equal(TimeSpan.FromSeconds(30.0), handler.KeepAlivePingDelay)
        Assert.Equal(TimeSpan.FromSeconds(10.0), handler.KeepAlivePingTimeout)
        Assert.Equal(TimeSpan.FromMinutes(10.0), handler.PooledConnectionIdleTimeout)
        Assert.Equal(TimeSpan.FromMinutes(30.0), handler.PooledConnectionLifetime)
        Assert.Equal(64, handler.MaxConnectionsPerServer)
        Assert.Null(handler.ConnectCallback)

    [<Fact>]
    let ``Relay forwards H3 request, strips hop-by-hop headers, and records stats`` () = task {
        if not (OperatingSystem.IsWindows()) then
            let folder = tempFolder ()
            try
                use recorder =
                    new RecordingHandler(fun _ _ -> task {
                        let reply = new HttpResponseMessage(HttpStatusCode.OK)
                        reply.Version <- HttpVersion.Version30
                        reply.Headers.TryAddWithoutValidation("X-Upstream-Trace", "ok-h3") |> ignore
                        reply.Content <- new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json")
                        return reply
                    })
                let relay = new OmpEgress.RelayHost(folder, recorder)
                try
                    do! relay.StartAsync(CancellationToken.None)
                    if not (OperatingSystem.IsWindows()) then
                        let mode = File.GetUnixFileMode(relay.SocketPath)
                        Assert.Equal(UnixFileMode.UserRead ||| UnixFileMode.UserWrite, mode)

                    use client = unixClient relay.SocketPath
                    use req = new HttpRequestMessage(HttpMethod.Post, "http://egress.local/egress")
                    req.Headers.TryAddWithoutValidation(OmpEgress.TargetUrlHeader, "https://cloud.stencil.so/v1/chat/completions?stream=1") |> ignore
                    req.Headers.TryAddWithoutValidation("Authorization", "Bearer test-token") |> ignore
                    req.Headers.ConnectionClose <- true
                    req.Headers.TryAddWithoutValidation("Keep-Alive", "timeout=5") |> ignore
                    req.Headers.TryAddWithoutValidation("Proxy-Connection", "close") |> ignore
                    req.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, br") |> ignore
                    req.Content <- new StringContent("{\"model\":\"deepseek\"}", Encoding.UTF8, "application/json")

                    use! res = client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead)
                    Assert.Equal(HttpStatusCode.OK, res.StatusCode)
                    Assert.Equal("ok-h3", res.Headers.GetValues("X-Upstream-Trace") |> Seq.head)
                    let! body = res.Content.ReadAsStringAsync()
                    Assert.Equal("{\"ok\":true}", body)

                    let captured = recorder.LastRequest.Value
                    Assert.Equal("https://cloud.stencil.so/v1/chat/completions?stream=1", captured.RequestUri.AbsoluteUri)
                    Assert.Equal(HttpVersion.Version30, captured.Version)
                    Assert.Equal(HttpVersionPolicy.RequestVersionOrLower, captured.VersionPolicy)
                    // Leave Host unset so SocketsHttpHandler derives it from the request URI.
                    Assert.Null(captured.Headers.Host)
                    Assert.Equal("cloud.stencil.so", captured.RequestUri.Authority)
                    Assert.Equal("{\"model\":\"deepseek\"}", recorder.LastBody)
                    Assert.Contains(recorder.LastHeaders, fun (k, v) -> k.Equals("Authorization", StringComparison.OrdinalIgnoreCase) && v = "Bearer test-token")
                    Assert.Contains(recorder.LastHeaders, fun (k, v) -> k.Equals("Accept-Encoding", StringComparison.OrdinalIgnoreCase) && v.Contains("gzip"))
                    Assert.Contains(recorder.LastHeaders, fun (k, v) -> k.Equals("Accept-Encoding", StringComparison.OrdinalIgnoreCase) && v.Contains("br"))
                    Assert.DoesNotContain(recorder.LastHeaders, fun (k, _) -> k.Equals("Connection", StringComparison.OrdinalIgnoreCase))
                    Assert.DoesNotContain(recorder.LastHeaders, fun (k, _) -> k.Equals("Proxy-Connection", StringComparison.OrdinalIgnoreCase))
                    Assert.DoesNotContain(recorder.LastHeaders, fun (k, _) -> k.Equals("Keep-Alive", StringComparison.OrdinalIgnoreCase))
                    Assert.DoesNotContain(recorder.LastHeaders, fun (k, _) -> k.Equals(OmpEgress.TargetUrlHeader, StringComparison.OrdinalIgnoreCase))

                    use! statsRes = client.GetAsync("http://egress.local/stats")
                    Assert.Equal(HttpStatusCode.OK, statsRes.StatusCode)
                    let! statsJson = statsRes.Content.ReadAsStringAsync()
                    use doc = JsonDocument.Parse(statsJson)
                    Assert.True(doc.RootElement.GetProperty("ok").GetBoolean())
                    Assert.Equal(1L, doc.RootElement.GetProperty("h3").GetInt64())
                    Assert.Equal(0L, doc.RootElement.GetProperty("errors").GetInt64())
                finally
                    (relay :> IAsyncDisposable).DisposeAsync().AsTask().GetAwaiter().GetResult()
            finally
                OmpWorker.deleteDirectoryBestEffort folder
    }

    [<Fact>]
    let ``Relay streams SSE chunks immediately without buffering`` () = task {
        if not (OperatingSystem.IsWindows()) then
            let folder = tempFolder ()
            try
                let releaseSecond = TaskCompletionSource<unit>(TaskCreationOptions.RunContinuationsAsynchronously)
                use recorder =
                    new RecordingHandler(fun _ ct -> task {
                        let pipe = new System.IO.Pipelines.Pipe()
                        let _writer = task {
                            try
                                let chunk1 = Encoding.UTF8.GetBytes("data: first\n\n")
                                let! _ = pipe.Writer.WriteAsync(chunk1, ct)
                                let! _ = pipe.Writer.FlushAsync(ct)
                                do! releaseSecond.Task.WaitAsync(ct)
                                let chunk2 = Encoding.UTF8.GetBytes("data: second\n\n")
                                let! _ = pipe.Writer.WriteAsync(chunk2, ct)
                                let! _ = pipe.Writer.FlushAsync(ct)
                                do! pipe.Writer.CompleteAsync()
                            with ex ->
                                do! pipe.Writer.CompleteAsync(ex)
                        }
                        let reply = new HttpResponseMessage(HttpStatusCode.OK)
                        reply.Version <- HttpVersion.Version20
                        reply.Content <- new StreamContent(pipe.Reader.AsStream())
                        reply.Content.Headers.ContentType <- Headers.MediaTypeHeaderValue("text/event-stream")
                        return reply
                    })
                let relay = new OmpEgress.RelayHost(folder, recorder)
                try
                    do! relay.StartAsync(CancellationToken.None)
                    use client = unixClient relay.SocketPath
                    use req = new HttpRequestMessage(HttpMethod.Get, "http://egress.local/egress")
                    req.Headers.TryAddWithoutValidation(OmpEgress.TargetUrlHeader, "https://cloud.stencil.so/v1/stream") |> ignore
                    use! res = client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead)
                    use! stream = res.Content.ReadAsStreamAsync()
                    use reader = new StreamReader(stream, Encoding.UTF8)

                    let! firstLine = reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5.0))
                    Assert.Equal("data: first", firstLine)

                    releaseSecond.SetResult(())
                    let! _ = reader.ReadLineAsync()
                    let! secondLine = reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5.0))
                    Assert.Equal("data: second", secondLine)
                finally
                    (relay :> IAsyncDisposable).DisposeAsync().AsTask().GetAwaiter().GetResult()
            finally
                OmpWorker.deleteDirectoryBestEffort folder
    }

    [<Fact>]
    let ``Relay rejects invalid target URL and surfaces upstream transport errors`` () = task {
        if not (OperatingSystem.IsWindows()) then
            let folder = tempFolder ()
            try
                use recorder =
                    new RecordingHandler(fun _ _ -> task {
                        return raise (HttpRequestException("synthetic upstream reset"))
                    })
                let relay = new OmpEgress.RelayHost(folder, recorder)
                try
                    do! relay.StartAsync(CancellationToken.None)
                    use client = unixClient relay.SocketPath

                    use badReq = new HttpRequestMessage(HttpMethod.Get, "http://egress.local/egress")
                    badReq.Headers.TryAddWithoutValidation(OmpEgress.TargetUrlHeader, "file:///etc/passwd") |> ignore
                    use! badRes = client.SendAsync(badReq)
                    Assert.Equal(HttpStatusCode.BadRequest, badRes.StatusCode)
                    Assert.True(badRes.Headers.Contains(OmpEgress.ErrorHeader))

                    use failReq = new HttpRequestMessage(HttpMethod.Get, "http://egress.local/egress")
                    failReq.Headers.TryAddWithoutValidation(OmpEgress.TargetUrlHeader, "https://cloud.stencil.so/v1/fail") |> ignore
                    use! failRes = client.SendAsync(failReq)
                    Assert.Equal(HttpStatusCode.BadGateway, failRes.StatusCode)
                    Assert.Contains("synthetic upstream reset", failRes.Headers.GetValues(OmpEgress.ErrorHeader) |> Seq.head)
                    Assert.Equal(1L, relay.ErrorCount)
                finally
                    (relay :> IAsyncDisposable).DisposeAsync().AsTask().GetAwaiter().GetResult()
            finally
                OmpWorker.deleteDirectoryBestEffort folder
    }
