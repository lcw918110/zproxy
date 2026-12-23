namespace ZProxy

open System
open System.Collections.Concurrent
open System.Diagnostics
open System.Globalization
open System.IO
open System.Net
open System.Net.Http
open System.Net.Sockets
open System.Security.Cryptography
open System.Threading
open System.Threading.Tasks

/// Own one optional Bun worker and its private duplex HTTP connections.
module OmpWorker =
    [<Literal>]
    let IpcTokenHeader = "X-Zproxy-Ipc-Token"

    [<Literal>]
    let IpcTokenEnvironment = "ZPROXY_IPC_TOKEN"

    type IpcMode =
        | UnixDomainSocket
        | AuthenticatedLoopbackTcp

    let defaultIpcMode () =
        if OperatingSystem.IsWindows() then AuthenticatedLoopbackTcp
        else UnixDomainSocket

    /// Keep POSIX Unix socket paths well below macOS's 104-byte sun_path limit.
    let shortTempRoot () =
        let standard = Path.GetTempPath()
        if not (OperatingSystem.IsWindows()) && standard.Length > 48 && Directory.Exists("/tmp") then
            "/tmp"
        else
            standard

    let createPrivateDirectory (path: string) =
        if OperatingSystem.IsWindows() then
            Directory.CreateDirectory(path) |> ignore
        else
            let mode = UnixFileMode.UserRead ||| UnixFileMode.UserWrite ||| UnixFileMode.UserExecute
            Directory.CreateDirectory(path, mode) |> ignore
            File.SetUnixFileMode(path, mode)

    let deleteDirectoryBestEffort (path: string) =
        let mutable attempt = 0
        let mutable finished = not (Directory.Exists(path))
        while not finished do
            try
                if Directory.Exists(path) then Directory.Delete(path, true)
                finished <- true
            with
            | :? IOException
            | :? UnauthorizedAccessException when attempt < 5 ->
                attempt <- attempt + 1
                Thread.Sleep(25 * attempt)
            | _ ->
                finished <- true

    let tryParseLoopbackTcp (value: string) : IPEndPoint option =
        if String.IsNullOrWhiteSpace(value) || not (value.StartsWith("tcp://127.0.0.1:", StringComparison.Ordinal)) then
            None
        else
            let portText = value.Substring("tcp://127.0.0.1:".Length).Trim()
            match Int32.TryParse(portText, NumberStyles.None, CultureInfo.InvariantCulture) with
            | true, port when port >= 1 && port <= 65535 -> Some(IPEndPoint(IPAddress.Loopback, port))
            | _ -> None

    let private logLock = obj()

    /// Replace long secret-like runs before a worker line reaches the process log.
    let private redact (line: string) =
        let out = System.Text.StringBuilder(line.Length)
        let isToken (c: char) = Char.IsLetterOrDigit c || c = '_' || c = '-' || c = '.'
        let mutable runStart = -1
        let mutable i = 0
        while i < line.Length do
            if isToken line[i] then
                if runStart < 0 then runStart <- i
            else
                if runStart >= 0 then
                    let len = i - runStart
                    if len >= 40 then out.Append("<redacted>") |> ignore
                    else out.Append(line, runStart, len) |> ignore
                    runStart <- -1
                out.Append(line[i]) |> ignore
            i <- i + 1
        if runStart >= 0 then
            let len = line.Length - runStart
            if len >= 40 then out.Append("<redacted>") |> ignore
            else out.Append(line, runStart, len) |> ignore
        out.ToString()

    let private logWorker (role: string) (stream: string) (line: string) =
        if not (String.IsNullOrWhiteSpace line) then
            let masked = redact line
            let text = if masked.Length > 4000 then masked.Substring(0, 4000) + "..." else masked
            lock logLock (fun () -> eprintfn "zproxy: omp[%s/%s] %s" role stream text)

    /// Bun uses Content-Length: 0 rather than chunked when no bytes were written.
    /// Keep the private protocol strict for every response containing data.
    let responseFraming (head: HttpWire.Head) =
        let reject code message =
            eprintfn "zproxy: omp ipc response rejected code=%s" code
            raise (InvalidDataException(message))
        let parts = head.StartLine.Split(' ', 3)
        let status =
            match parts with
            | [| "HTTP/1.1"; value; _ |] ->
                match Int32.TryParse(value) with true, code when code >= 200 && code <= 599 -> code | _ -> 0
            | _ -> 0
        if status = 0 then reject "invalid_status" "Invalid OMP response status."
        let fields (name: string) =
            head.Headers
            |> List.choose (fun (key, value) -> if key.Equals(name, StringComparison.OrdinalIgnoreCase) then Some value else None)
        let hasBody =
            match fields "Transfer-Encoding", fields "Content-Length" with
            | [ encoding ], [] when encoding.Equals("chunked", StringComparison.OrdinalIgnoreCase) -> true
            | [], [ "0" ] -> false
            | _ -> reject "invalid_framing" "The OMP worker response must be chunked or explicitly empty."
        status, hasBody

    type Worker(options: Options.OmpOptions, role: string, ?ipcMode: IpcMode) =
        let mode = defaultArg ipcMode (defaultIpcMode ())
        let folder = Path.Combine(shortTempRoot (), "zpx-" + Guid.NewGuid().ToString("N").Substring(0, 12))
        let socketPath = Path.Combine(folder, "worker.sock")
        let stop = new CancellationTokenSource()
        let child = new Process()
        let writers = ConcurrentDictionary<int, Task>()
        let mutable tcpEndpoint: IPEndPoint option = None
        let mutable ipcToken: string option = None
        let mutable nextCall = 0
        let mutable disposed = 0
        let mutable started = false
        let mutable output = Task.CompletedTask
        let mutable errors = Task.CompletedTask

        let drain (reader: StreamReader) (stream: string) = task {
            try
                let mutable active = true
                while active do
                    let! line = reader.ReadLineAsync()
                    if isNull line then active <- false
                    else logWorker role stream line
            with
            | :? OperationCanceledException -> ()
            | :? ObjectDisposedException -> ()
            | :? IOException -> ()
        }

        member _.Folder = folder
        member _.IpcMode = mode
        member _.ForgePrepared =
            let exists (parts: string array) = File.Exists(Path.Combine(parts))
            let developmentRuntime =
                exists [| options.Directory; "forge"; "venv"; "bin"; "python" |]
                || exists [| options.Directory; "forge"; "venv"; "Scripts"; "python.exe" |]
            let portableRuntime =
                exists [| options.Directory; "forge"; "site-packages"; "forge"; "__init__.py" |]
                && exists [| options.Directory; "forge-bridge"; "bootstrap.py" |]
            role = "local" && (developmentRuntime || portableRuntime)
        member _.Completion: Task = child.WaitForExitAsync()

        member _.StartAsync(ct: CancellationToken, ?egressSocket: string) = task {
            if role <> "local" && role <> "remote" then invalidArg "role" "Unknown OMP worker role."
            if role = "remote" && OperatingSystem.IsWindows() then
                invalidOp "The remote OMP server worker requires Linux or macOS."
            let entry = Path.Combine(Path.GetFullPath(options.Directory), role + ".mjs")
            if not (File.Exists(entry)) || not (File.Exists(options.Bun)) then
                invalidArg "options" "The OMP bundle or its Bun executable is missing."
            createPrivateDirectory folder
            let info = ProcessStartInfo(Path.GetFullPath(options.Bun))
            info.UseShellExecute <- false
            info.CreateNoWindow <- true
            info.RedirectStandardInput <- true
            info.RedirectStandardOutput <- true
            info.RedirectStandardError <- true
            info.WorkingDirectory <- Path.GetFullPath(options.Directory)
            if role = "local" then
                let allowedKeys =
                    [ "PATH"; "LD_LIBRARY_PATH"; "DYLD_LIBRARY_PATH"; "DYLD_FALLBACK_LIBRARY_PATH"
                      "TMPDIR"; "TEMP"; "TMP"; "LANG"; "LC_ALL"; "TZ"
                      "SystemRoot"; "SYSTEMDRIVE"; "WINDIR"; "COMSPEC"; "PATHEXT"; "PROCESSOR_ARCHITECTURE"; "NUMBER_OF_PROCESSORS"
                      "ZPROXY_OMP_TRACE"; "ZPROXY_OMP_TRACE_DIR"; "ZPROXY_PYTHON" ]
                let environment =
                    allowedKeys
                    |> List.choose (fun key -> match info.Environment.TryGetValue(key) with true, value -> Some(key, value) | _ -> None)
                info.Environment.Clear()
                for key, value in environment do info.Environment[key] <- value
                info.Environment["PI_CODING_AGENT_DIR"] <- folder
                info.Environment["PI_NATIVES_DIR"] <- Path.Combine(folder, "natives")
                if OperatingSystem.IsWindows() then
                    info.Environment["TEMP"] <- folder
                    info.Environment["TMP"] <- folder
            info.Environment.Remove("BUN_OPTIONS") |> ignore
            info.Environment.Remove("NODE_OPTIONS") |> ignore
            info.Environment.Remove(IpcTokenEnvironment) |> ignore
            info.Environment["ZPROXY_PARENT_PID"] <- string Environment.ProcessId
            info.Environment["ZPROXY_PARENT_STDIN"] <- "1"
            info.ArgumentList.Add(entry)
            info.ArgumentList.Add("--socket")
            match mode with
            | UnixDomainSocket ->
                info.ArgumentList.Add(socketPath)
            | AuthenticatedLoopbackTcp ->
                let tokenBytes = RandomNumberGenerator.GetBytes(32)
                let token = Convert.ToHexString(tokenBytes).ToLowerInvariant()
                CryptographicOperations.ZeroMemory(tokenBytes.AsSpan())
                ipcToken <- Some token
                info.Environment[IpcTokenEnvironment] <- token
                info.ArgumentList.Add("tcp://127.0.0.1:0")
            if role = "local" && options.ReasoningOrder then info.ArgumentList.Add("--reasoning-order")
            options.Config |> Option.iter (fun path ->
                info.ArgumentList.Add("--config")
                info.ArgumentList.Add(Path.GetFullPath(path)))
            if role = "remote" then
                egressSocket |> Option.iter (fun path ->
                    info.ArgumentList.Add("--egress-socket")
                    info.ArgumentList.Add(Path.GetFullPath(path)))
            child.StartInfo <- info
            if not (child.Start()) then raise (IOException("The OMP worker did not start."))
            started <- true
            errors <- drain child.StandardError "stderr"
            use deadline = CancellationTokenSource.CreateLinkedTokenSource(ct)
            deadline.CancelAfter(TimeSpan.FromSeconds(60.0))
            let! ready = child.StandardOutput.ReadLineAsync(deadline.Token)
            match mode with
            | UnixDomainSocket ->
                if ready <> "READY" || child.HasExited then
                    raise (IOException("The OMP worker did not become ready. Check its bundle and server configuration."))
            | AuthenticatedLoopbackTcp ->
                if isNull ready || child.HasExited || not (ready.StartsWith("READY ", StringComparison.Ordinal)) then
                    raise (IOException("The OMP worker did not become ready. Check its bundle and server configuration."))
                match tryParseLoopbackTcp (ready.Substring(6).Trim()) with
                | Some endpoint -> tcpEndpoint <- Some endpoint
                | None -> raise (IOException("The OMP worker reported an invalid loopback endpoint."))
            output <- drain child.StandardOutput "stdout"
        }

        member this.SendAsync(path: string, headers: (string * string) list,
                              writeBody: Stream -> CancellationToken -> Task, ct: CancellationToken) =
            this.SendAsync("POST", path, headers, writeBody, ct)

        /// One request over the private socket. A bodyless method sends an explicit
        /// zero length instead of a chunked body, so a read-only endpoint sees a
        /// plain GET.
        member _.SendAsync(method: string, path: string, headers: (string * string) list,
                           writeBody: Stream -> CancellationToken -> Task, ct: CancellationToken) = task {
            let lifetime = CancellationTokenSource.CreateLinkedTokenSource(stop.Token, ct)
            let token = lifetime.Token
            let socket =
                match mode with
                | UnixDomainSocket -> new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified)
                | AuthenticatedLoopbackTcp ->
                    let tcp = new Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp)
                    tcp.NoDelay <- true
                    tcp
            let mutable wire: HttpWire.Connection option = None
            let mutable registration = Unchecked.defaultof<CancellationTokenRegistration>
            let mutable closed = 0
            let close () =
                if Interlocked.Exchange(&closed, 1) = 0 then
                    lifetime.Cancel()
                    registration.Dispose()
                    wire |> Option.iter (fun value -> (value :> IDisposable).Dispose())
                    socket.Dispose()
                    lifetime.Dispose()
            try
                match mode with
                | UnixDomainSocket ->
                    do! socket.ConnectAsync(UnixDomainSocketEndPoint(socketPath), token)
                | AuthenticatedLoopbackTcp ->
                    match tcpEndpoint with
                    | Some endpoint -> do! socket.ConnectAsync(endpoint, token)
                    | None -> raise (InvalidOperationException("The OMP worker loopback endpoint is not initialized."))
                let connection = new HttpWire.Connection(new NetworkStream(socket, ownsSocket = true))
                wire <- Some connection
                registration <- token.Register(fun () -> (connection :> IDisposable).Dispose())
                let fields =
                    headers |> List.filter (fun (name, _) ->
                        not (List.exists (fun key -> name.Equals(key, StringComparison.OrdinalIgnoreCase))
                            [ "Content-Length"; "Transfer-Encoding"; "Host"; "Connection"; IpcTokenHeader ]))
                let authFields =
                    match ipcToken with
                    | Some secret -> [ IpcTokenHeader, secret ]
                    | None -> []
                let bodyless = method = "GET" || method = "HEAD"
                do! connection.WriteHeadAsync(
                    { StartLine = method + " " + path + " HTTP/1.1"
                      Headers = [ "Host", "localhost" ]
                                @ authFields
                                @ (if bodyless then [ "Content-Length", "0" ]
                                   else [ "Transfer-Encoding", "chunked" ])
                                @ [ "Connection", "close" ] @ fields }, token)
                let id = Interlocked.Increment(&nextCall)
                let writing = task {
                    try
                        if not bodyless then do! writeBody connection.Body token
                        do! connection.CompleteWritesAsync(token)
                    with _ -> (connection :> IDisposable).Dispose()
                }
                writers[id] <- writing
                writing.ContinueWith((fun (_: Task) -> writers.TryRemove(id) |> ignore), TaskScheduler.Default) |> ignore
                let! head = connection.ReadHeadAsync(token)
                let status, hasBody = responseFraming head
                let response = new HttpResponseMessage(enum<HttpStatusCode> status)
                let body = if hasBody then connection.Body else Stream.Null
                response.Content <- new StreamContent(new Flow.OwnedReadStream(body, close))
                HttpUtils.addResponseHeaders response head.Headers
                return response, head.Headers
            with error ->
                close ()
                return raise error
        }

        interface IAsyncDisposable with
            member this.DisposeAsync() = ValueTask(task {
                if Interlocked.Exchange(&disposed, 1) = 0 then
                    try
                        if started && not child.HasExited then
                            try
                                use deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3.0))
                                let! response, _ = this.SendAsync("/shutdown", [], (fun _ _ -> Task.CompletedTask), deadline.Token)
                                response.Dispose()
                                try child.StandardInput.Close() with _ -> ()
                                do! child.WaitForExitAsync(deadline.Token)
                            with _ ->
                                try child.StandardInput.Close() with _ -> ()
                                if not child.HasExited then child.Kill(entireProcessTree = true)
                        stop.Cancel()
                        if started then do! child.WaitForExitAsync()
                        do! Task.WhenAll(writers.Values |> Seq.toArray)
                        do! Task.WhenAll(output, errors)
                    finally
                        ipcToken <- None
                        tcpEndpoint <- None
                        stop.Dispose()
                        child.Dispose()
                        deleteDirectoryBestEffort folder
            })
