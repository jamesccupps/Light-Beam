// (1.8.2, Beam 1.57) Beam's HTTP API for the work agent and the sign-in helper (signin\: built from the same file):
// moved here from Agent.cs as it was.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace BeamWork
{
    sealed class ApiException : Exception
    {
        public readonly int Status;
        public readonly string Reason;
        public ApiException(int status, string message, string reason) : base(message) { Status = status; Reason = reason; }
    }

    sealed class Api
    {
        readonly Config cfg;
        readonly HttpClient http;

        public Api(Config cfg)
        {
            this.cfg = cfg;
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            // (1.4.1) .NET Framework allows 2 connections per server unless told: the event stream holds one, and a request
            // made while both were busy went down the stream's own connection, behind it, and waited there for good (the
            // 1.3.4 and 1.4.0 downloads, 2026-12-04). 16, as Beam.exe.
            if (ServicePointManager.DefaultConnectionLimit < 16) ServicePointManager.DefaultConnectionLimit = 16;
            http = new HttpClient(new HttpClientHandler { UseCookies = false, AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate });
            http.Timeout = Timeout.InfiniteTimeSpan;
        }

        // Who this is, on every request (and the relay's WebSocket).
        public List<KeyValuePair<string, string>> Headers()
        {
            var h = new List<KeyValuePair<string, string>>();
            if (!string.IsNullOrEmpty(cfg.Token)) h.Add(new KeyValuePair<string, string>("Authorization", "Bearer " + cfg.Token));
            h.Add(new KeyValuePair<string, string>("X-Beam-Device-Id", cfg.DeviceId));
            h.Add(new KeyValuePair<string, string>("X-Beam-Device", Uri.EscapeDataString(cfg.Name ?? Machine.Name)));
#if SIGNIN
            h.Add(new KeyValuePair<string, string>("X-Beam-Platform", "signin"));
#else
            h.Add(new KeyValuePair<string, string>("X-Beam-Platform", "work"));
#endif
            h.Add(new KeyValuePair<string, string>("X-Beam-App-Version", Version.Text));
            if (!string.IsNullOrEmpty(cfg.DeviceKey)) h.Add(new KeyValuePair<string, string>("X-Beam-Device-Key", cfg.DeviceKey));
            if (!string.IsNullOrEmpty(cfg.Profile)) h.Add(new KeyValuePair<string, string>("X-Beam-Profile", cfg.Profile));
            return h;
        }

        HttpRequestMessage Make(HttpMethod method, string path, object body)
        {
            var req = new HttpRequestMessage(method, cfg.Server.TrimEnd('/') + path);
            foreach (var h in Headers()) req.Headers.TryAddWithoutValidation(h.Key, h.Value);
            if (body != null) req.Content = new StringContent(body as string ?? Json.Stringify(body), Encoding.UTF8, "application/json");
            return req;
        }

        public async Task<string> Call(HttpMethod method, string path, object body, int seconds, CancellationToken ct)
        {
            using (var cts = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                cts.CancelAfter(TimeSpan.FromSeconds(seconds));
                using (var res = await http.SendAsync(Make(method, path, body), HttpCompletionOption.ResponseContentRead, cts.Token).ConfigureAwait(false))
                {
                    string text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                    if (!res.IsSuccessStatusCode)
                    {
                        var d = Json.ParseObjectQuiet(text);
                        throw new ApiException((int)res.StatusCode, Json.Str(d, "error") ?? res.ReasonPhrase, Json.Str(d, "reason"));
                    }
                    return text;
                }
            }
        }

        // (1.1) A body of its own (a file's stream: a work PC's files sent to a device).
        public async Task<string> Send(HttpMethod method, string path, HttpContent content, Dictionary<string, string> headers = null)
        {
            var req = Make(method, path, null);
            req.Content = content;
            if (headers != null) foreach (var h in headers) req.Headers.TryAddWithoutValidation(h.Key, h.Value); // (1.5) a piece's X-Beam-Size
            using (var res = await http.SendAsync(req, HttpCompletionOption.ResponseContentRead, CancellationToken.None).ConfigureAwait(false))
            {
                string text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                if (!res.IsSuccessStatusCode) { var d = Json.ParseObjectQuiet(text); throw new ApiException((int)res.StatusCode, Json.Str(d, "error") ?? res.ReasonPhrase, Json.Str(d, "reason")); }
                return text;
            }
        }

        public Task<HttpResponseMessage> Open(string path, CancellationToken ct)
        {
            return http.SendAsync(Make(HttpMethod.Get, path, null), HttpCompletionOption.ResponseHeadersRead, ct);
        }

        // A file from Beam into `dest` (an update, an app). (1.4.1) Its answer starts within a minute and no piece takes
        // longer: a download that waits for good never holds up the next update check again.
        public async Task Download(string path, string dest, CancellationToken ct)
        {
            using (var cts = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                cts.CancelAfter(TimeSpan.FromSeconds(60));
                using (var res = await Open(path, cts.Token).ConfigureAwait(false))
                using (cts.Token.Register(() => { try { res.Dispose(); } catch { } }))
                {
                    if (!res.IsSuccessStatusCode) throw new ApiException((int)res.StatusCode, res.ReasonPhrase, null);
                    using (var src = await res.Content.ReadAsStreamAsync().ConfigureAwait(false))
                    using (var file = File.Create(dest))
                    {
                        var buf = new byte[81920];
                        for (;;)
                        {
                            cts.CancelAfter(TimeSpan.FromSeconds(60));
                            int n = await src.ReadAsync(buf, 0, buf.Length, cts.Token).ConfigureAwait(false);
                            if (n <= 0) break;
                            await file.WriteAsync(buf, 0, n).ConfigureAwait(false);
                        }
                    }
                    cts.Token.ThrowIfCancellationRequested();
                }
            }
        }
    }
}
