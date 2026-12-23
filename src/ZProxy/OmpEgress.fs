namespace ZProxy

open System
open System.Collections.Generic
open System.IO
open System.Net
open System.Net.Http
open System.Net.Quic
open System.Runtime.ExceptionServices
open System.Threading
open System.Threading.Tasks
open Microsoft.AspNetCore.Builder
open Microsoft.AspNetCore.Hosting
open Microsoft.AspNetCore.Http
open Microsoft.AspNetCore.Server.Kestrel.Core
open Microsoft.Extensions.Logging

/// Relay OMP worker outbound HTTP/HTTPS requests through .NET SocketsHttpHandler
/// with HTTP/3 (QUIC) preferred and aggressive HTTP/2 + HTTP/1.1 keep-alive pooling.
module OmpEgress =
    [<Literal>]
    let TargetUrlHeader = "X-Zproxy-Egress-Url"

    [<Literal>]
    let ErrorHeader = "X-Zproxy-Egress-Error"

    let private hopByHopHeaders =
        HashSet<string>(
            [ "Connection"
              "Keep-Alive"
              "Proxy-Connection"
              "Proxy-Authenticate"
              "Proxy-Authorization"
              "TE"
              "Trailer"
              "Transfer-Encoding"
              "Upgrade" ],
            StringComparer.OrdinalIgnoreCase)

    let private connectionTokens (headers: IHeaderDictionary) =
        let tokens = HashSet<string>(StringComparer.OrdinalIgnoreCase)
        match headers.TryGetValue("Connection") with
        | true, values ->
            for raw in values do
                if not (String.IsNullOrWhiteSpace(raw)) then
                    for part in raw.Split(',', StringSplitOptions.RemoveEmptyEntries) do
                        let trimmed = part.Trim()
                        if trimmed.Length > 0 then tokens.Add(trimmed) |> ignore
        | false, _ -> ()
        tokens

    let private upstreamConnectionTokens (headers: Headers.HttpResponseHeaders) =
        let tokens = HashSet<string>(StringComparer.OrdinalIgnoreCase)
        match headers.TryGetValues("Connection") with
        | true, values ->
            for raw in values do
                if not (String.IsNullOrWhiteSpace(raw)) then
                    for part in raw.Split(',', StringSplitOptions.RemoveEmptyEntries) do
                        let trimmed = part.Trim()
                        if trimmed.Length > 0 then tokens.Add(trimmed) |> ignore
        | false, _ -> ()
        tokens

    let private sanitizeError (message: string) =
        if String.IsNullOrWhiteSpace(message) then "Upstream egress request failed."
        else
            let cleaned = message.Replace("\r", " ").Replace("\n", " ").Trim()
            if cleaned.Length > 256 then cleaned.Substring(0, 256) else cleaned

    // Do not set ConnectCallback: SocketsHttpHandler disables HTTP/3 (QUIC)
    // whenever a custom ConnectCallback is installed, and its default TCP
    // connector already enables TCP_NODELAY and pools keep-alive connections.
    let createDefaultHandler () =
        new SocketsHttpHandler(
            AutomaticDecompression = DecompressionMethods.None,
            UseProxy = false,
            UseCookies = false,
            AllowAutoRedirect = false,
            PooledConnectionLifetime = TimeSpan.FromMinutes(30.0),
            PooledConnectionIdleTimeout = TimeSpan.FromMinutes(10.0),
            MaxConnectionsPerServer = 64,
            EnableMultipleHttp2Connections = true,
            EnableMultipleHttp3Connections = true,
            KeepAlivePingPolicy = HttpKeepAlivePingPolicy.Always,
            KeepAlivePingDelay = TimeSpan.FromSeconds(30.0),
            KeepAlivePingTimeout = TimeSpan.FromSeconds(10.0),
            ConnectTimeout = TimeSpan.FromSeconds(10.0))

    let private tryParseTargetUrl (headers: IHeaderDictionary) =
        match headers.TryGetValue(TargetUrlHeader) with
        | true, values when values.Count = 1 ->
            let raw = values[0]
            let mutable uri: Uri = null
            if not (String.IsNullOrWhiteSpace(raw))
               && Uri.TryCreate(raw.Trim(), UriKind.Absolute, &uri)
               && (uri.Scheme.Equals(Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase)
                   || uri.Scheme.Equals(Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)) then
                Some uri
            else
                None
        | _ -> None

    let private statusAllowsBody (method: string) (status: int) =
        not (method.Equals("HEAD", StringComparison.OrdinalIgnoreCase))
        && status <> 204
        && status <> 205
        && status <> 304
        && (status < 100 || status >= 200)

    /// Host one private 0600 Unix socket that forwards OMP outbound HTTP requests over H3/H2/H1.1.
    type RelayHost(folder: string, ?handler: HttpMessageHandler) =
        let socketPath = Path.Combine(folder, "egress.sock")
        let ownsHandler = handler.IsNone
        let actualHandler =
            match handler with
            | Some h -> h
            | None -> createDefaultHandler () :> HttpMessageHandler
        let client = new HttpClient(actualHandler, disposeHandler = ownsHandler)
        do client.Timeout <- Timeout.InfiniteTimeSpan
        let startGate = new SemaphoreSlim(1, 1)
        let shutdown = new CancellationTokenSource()
        let mutable app: WebApplication option = None
        let mutable disposed = 0
        let mutable h3Count = 0L
        let mutable h2Count = 0L
        let mutable h1Count = 0L
        let mutable errorCount = 0L

        let handleStats (context: HttpContext) : Task = task {
            context.Response.StatusCode <- 200
            context.Response.ContentType <- "application/json"
            let quicSupported = if QuicConnection.IsSupported then "true" else "false"
            let payload =
                "{\"ok\":true,\"quicSupported\":" + quicSupported
                + ",\"h3\":" + string (Interlocked.Read(&h3Count))
                + ",\"h2\":" + string (Interlocked.Read(&h2Count))
                + ",\"h1\":" + string (Interlocked.Read(&h1Count))
                + ",\"errors\":" + string (Interlocked.Read(&errorCount)) + "}"
            do! context.Response.WriteAsync(payload, context.RequestAborted)
        }

        let handleEgress (context: HttpContext) : Task = task {
            if context.Request.Method = "GET" && context.Request.Path.Value = "/stats" then
                do! handleStats context
            else
                match tryParseTargetUrl context.Request.Headers with
                | None ->
                    context.Response.StatusCode <- 400
                    context.Response.Headers[ErrorHeader] <- "Invalid or missing X-Zproxy-Egress-Url header."
                    context.Response.ContentType <- "text/plain; charset=utf-8"
                    do! context.Response.WriteAsync("Invalid or missing X-Zproxy-Egress-Url header.", context.RequestAborted)
                | Some targetUri ->
                    use linked = CancellationTokenSource.CreateLinkedTokenSource(shutdown.Token, context.RequestAborted)
                    let token = linked.Token
                    try
                        use outbound = new HttpRequestMessage(HttpMethod(context.Request.Method), targetUri)
                        outbound.Version <- HttpVersion.Version30
                        outbound.VersionPolicy <- HttpVersionPolicy.RequestVersionOrLower

                        let hasBody =
                            context.Request.Headers.ContainsKey("Transfer-Encoding")
                            || (context.Request.ContentLength.HasValue && context.Request.ContentLength.Value > 0L)

                        if hasBody then
                            let content = new StreamContent(new Flow.BorrowedStream(context.Request.Body))
                            if context.Request.ContentLength.HasValue then
                                content.Headers.ContentLength <- context.Request.ContentLength
                            outbound.Content <- content

                        let skipConn = connectionTokens context.Request.Headers
                        for header in context.Request.Headers do
                            let name = header.Key
                            if not (hopByHopHeaders.Contains(name))
                               && not (skipConn.Contains(name))
                               && not (name.Equals("Host", StringComparison.OrdinalIgnoreCase))
                               && not (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
                               && not (name.Equals(TargetUrlHeader, StringComparison.OrdinalIgnoreCase)) then
                                let values: IEnumerable<string> = header.Value :> IEnumerable<string>
                                if not (outbound.Headers.TryAddWithoutValidation(name, values)) then
                                    if isNull outbound.Content then
                                        outbound.Content <- new ByteArrayContent(Array.Empty<byte>())
                                    outbound.Content.Headers.TryAddWithoutValidation(name, values) |> ignore


                        use! upstream = client.SendAsync(outbound, HttpCompletionOption.ResponseHeadersRead, token)
                        match upstream.Version.Major with
                        | 3 -> Interlocked.Increment(&h3Count) |> ignore
                        | 2 -> Interlocked.Increment(&h2Count) |> ignore
                        | _ -> Interlocked.Increment(&h1Count) |> ignore

                        let status = int upstream.StatusCode
                        context.Response.StatusCode <- status

                        let skipUpstreamConn = upstreamConnectionTokens upstream.Headers
                        let copyHeaders (headers: Headers.HttpHeaders) =
                            for header in headers do
                                let name = header.Key
                                if not (hopByHopHeaders.Contains(name)) && not (skipUpstreamConn.Contains(name)) then
                                    for value in header.Value do
                                        context.Response.Headers.Append(name, value)

                        copyHeaders upstream.Headers
                        if not (isNull upstream.Content) then
                            copyHeaders upstream.Content.Headers

                        if not (statusAllowsBody context.Request.Method status) || isNull upstream.Content then
                            do! context.Response.StartAsync(token)
                        else
                            use! upstreamStream = upstream.Content.ReadAsStreamAsync(token)
                            do! context.Response.StartAsync(token)
                            let buffer = Array.zeroCreate<byte> 16384
                            let mutable reading = true
                            while reading do
                                let! count = upstreamStream.ReadAsync(buffer.AsMemory(), token)
                                if count = 0 then
                                    reading <- false
                                else
                                    do! context.Response.Body.WriteAsync(buffer.AsMemory(0, count), token)
                                    do! context.Response.Body.FlushAsync(token)
                    with
                    | :? OperationCanceledException when token.IsCancellationRequested ->
                        context.Abort()
                    | error ->
                        Interlocked.Increment(&errorCount) |> ignore
                        if context.Response.HasStarted then
                            context.Abort()
                        else
                            let message = sanitizeError error.Message
                            context.Response.Clear()
                            context.Response.StatusCode <- 502
                            context.Response.Headers[ErrorHeader] <- message
                            context.Response.ContentType <- "text/plain; charset=utf-8"
                            do! context.Response.WriteAsync(message, token)
        }

        member _.SocketPath = socketPath
        member _.H3Count = Interlocked.Read(&h3Count)
        member _.H2Count = Interlocked.Read(&h2Count)
        member _.H1Count = Interlocked.Read(&h1Count)
        member _.ErrorCount = Interlocked.Read(&errorCount)

        member _.StartAsync(ct: CancellationToken) = task {
            ObjectDisposedException.ThrowIf(Volatile.Read(&disposed) <> 0, nameof RelayHost)
            if app.IsNone then
                do! startGate.WaitAsync(ct)
                try
                    ObjectDisposedException.ThrowIf(Volatile.Read(&disposed) <> 0, nameof RelayHost)
                    if app.IsNone then
                        OmpWorker.createPrivateDirectory folder
                        if File.Exists(socketPath) then File.Delete(socketPath)
                        let builder =
                            WebApplication.CreateSlimBuilder(
                                WebApplicationOptions(ContentRootPath = AppContext.BaseDirectory, Args = [||]))
                        builder.Logging.ClearProviders() |> ignore
                        builder.WebHost.ConfigureKestrel(fun server ->
                            server.Limits.MaxRequestBodySize <- Nullable()
                            server.ListenUnixSocket(socketPath, fun endpoint -> endpoint.Protocols <- HttpProtocols.Http1)) |> ignore
                        let server = builder.Build()
                        server.Run(RequestDelegate(handleEgress))
                        let mutable started = false
                        try
                            do! server.StartAsync(ct)
                            started <- true
                            if not (OperatingSystem.IsWindows()) then
                                File.SetUnixFileMode(socketPath, UnixFileMode.UserRead ||| UnixFileMode.UserWrite)
                            app <- Some server
                        with error ->
                            let captured = ExceptionDispatchInfo.Capture(error)
                            if started then
                                try
                                    use stopTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(3.0))
                                    do! server.StopAsync(stopTimeout.Token)
                                with _ -> ()
                            try do! server.DisposeAsync() with _ -> ()
                            try if File.Exists(socketPath) then File.Delete(socketPath) with _ -> ()
                            captured.Throw()
                finally
                    startGate.Release() |> ignore
        }

        interface IAsyncDisposable with
            member _.DisposeAsync() = ValueTask(task {
                if Interlocked.Exchange(&disposed, 1) = 0 then
                    shutdown.Cancel()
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
                        try if File.Exists(socketPath) then File.Delete(socketPath) with _ -> ()
                        client.Dispose()
                    finally
                        startGate.Release() |> ignore
                        startGate.Dispose()
                        shutdown.Dispose()
            })
