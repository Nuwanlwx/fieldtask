using System.Security.Cryptography;
using System.Text;
using FieldTask.Api.Auth;
using FieldTask.Api.Middleware;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.Infrastructure;
using Microsoft.Extensions.Options;
using Serilog.Context;

namespace FieldTask.Api.Idempotency;

// Resource filter behind [Idempotent]. It runs after authorization filters (so 401/403/429 from the
// pipeline never create a record) and before model binding (so a replay never touches the service).
// Flow: validate user + key -> hash the request -> claim the key in the store -> replay, reject,
// or execute while copying the response -> store it (2xx/4xx) or drop the claim (exception, 5xx, cancel, too big).
// README "Idempotency" explains the design.
public class IdempotencyFilter(
    IIdempotencyStore store,
    IOptions<IdempotencyOptions> options,
    ILogger<IdempotencyFilter> logger) : IAsyncResourceFilter
{
    public const string KeyHeader = "Idempotency-Key";
    public const string LogProperty = "IdempotencyKey";

    private const int ServerErrorStart = StatusCodes.Status500InternalServerError;

    public async Task OnResourceExecutionAsync(ResourceExecutingContext context, ResourceExecutionDelegate next)
    {
        var http = context.HttpContext;

        var userId = http.User.GetUserId();
        if (userId is null)
        {
            // Token issued before the "sub" claim existed.
            context.Result = Problem(http, StatusCodes.Status401Unauthorized, "Please log in again");
            return;
        }

        var key = ReadKey(http.Request);
        if (key is null)
        {
            context.Result = Problem(http, StatusCodes.Status400BadRequest, "Idempotency-Key required",
                $"Send a unique {KeyHeader} header (1-64 characters: letters, digits, - _ . :).");
            return;
        }

        // For the WHOLE request, not only on replay: every attempt of one operation (first try, 5xx retries,
        // the replay) shares this property, so they can be correlated in the logs (Gate 1 decision 12).
        // The key was validated above, so it is safe to log.
        using (LogContext.PushProperty(LogProperty, key))
        {
            var requestHash = await HashRequestAsync(http.Request, options.Value.MaxRequestBytes, http.RequestAborted);
            if (requestHash is null)
            {
                // Before TryBeginAsync: an oversized request never creates or touches a record.
                logger.LogWarning("Request body over the {MaxRequestBytes} byte limit on {Path}",
                    options.Value.MaxRequestBytes, http.Request.Path.Value);
                context.Result = Problem(http, StatusCodes.Status413PayloadTooLarge, "Request body too large",
                    $"The request body may not be larger than {options.Value.MaxRequestBytes} bytes.");
                return;
            }

            var begin = await store.TryBeginAsync(userId.Value, key, requestHash, http.RequestAborted);

            switch (begin.Outcome)
            {
                case IdempotencyOutcome.Replay:
                    logger.LogInformation("Idempotent replay of key {IdempotencyKey} for user {UserId} on {Path}",
                        key, userId.Value, http.Request.Path.Value);
                    context.Result = new StoredResponseResult(begin.Response!);
                    return;

                case IdempotencyOutcome.HashMismatch:
                    logger.LogWarning("Idempotency key {IdempotencyKey} of user {UserId} reused for a different request on {Path}",
                        key, userId.Value, http.Request.Path.Value);
                    context.Result = Problem(http, StatusCodes.Status422UnprocessableEntity, "Idempotency key reused",
                        $"This {KeyHeader} was already used for a different request. Use a new key for a new request.");
                    return;

                case IdempotencyOutcome.InProgress:
                    // 429 rather than 409 on purpose: the client already treats 409 as "conflict" (dialog);
                    // 429 + Retry-After makes it wait and resend, and the resend then gets the replay.
                    http.Response.Headers.RetryAfter = "1";
                    context.Result = Problem(http, StatusCodes.Status429TooManyRequests, "Request already in progress",
                        "A request with this Idempotency-Key is still being processed. Retry shortly.");
                    return;

                case IdempotencyOutcome.Started:
                    await ExecuteAndStoreAsync(http, begin.RecordId!.Value, begin.ClaimToken!.Value, next);
                    return;

                default:
                    throw new InvalidOperationException($"Unhandled outcome: {begin.Outcome}");
            }
        }
    }

    private async Task ExecuteAndStoreAsync(HttpContext http, long recordId, Guid claimToken, ResourceExecutionDelegate next)
    {
        var maxBytes = options.Value.MaxStoredResponseBytes;
        var response = http.Response;
        var originalBody = response.Body;
        var tee = new CappedCopyStream(originalBody, maxBytes);
        response.Body = tee;

        var failed = false;
        try
        {
            var executed = await next();

            // Unhandled exception: ExceptionHandlingMiddleware will turn it into a 500 after we return.
            failed = executed.Exception is not null && !executed.ExceptionHandled;

            if (!failed)
            {
                // Push whatever the result wrote into our copy before we read it.
                await response.BodyWriter.FlushAsync(CancellationToken.None);
            }
        }
        catch
        {
            // Logged once by ExceptionHandlingMiddleware; here we only make sure the claim is dropped.
            failed = true;
            throw;
        }
        finally
        {
            response.Body = originalBody;

            // CancellationToken.None: the request token may already be cancelled, and the claim must be
            // resolved either way or the key stays "in progress" until the lease runs out.
            await ResolveClaimAsync(http, recordId, claimToken, tee, failed);
            await tee.DisposeAsync();
        }
    }

    private async Task ResolveClaimAsync(HttpContext http, long recordId, Guid claimToken, CappedCopyStream tee, bool failed)
    {
        var response = http.Response;
        var status = response.StatusCode;

        string? skipReason = null;
        if (failed) skipReason = "exception";
        else if (http.RequestAborted.IsCancellationRequested) skipReason = "request cancelled";
        else if (status >= ServerErrorStart) skipReason = $"status {status}";
        else if (tee.Overflowed) skipReason = "response over the storage cap";

        try
        {
            if (skipReason is not null)
            {
                // The retry must execute again (5xx and crashes are not replayable, requirements Q9).
                await store.AbandonAsync(recordId, claimToken, CancellationToken.None);
                logger.LogInformation("Idempotency record {RecordId} abandoned: {Reason}", recordId, skipReason);
                return;
            }

            var body = tee.CopiedLength > 0
                ? Encoding.UTF8.GetString(tee.CopiedBytes.Span)
                : null;
            var location = response.Headers.Location.ToString();

            await store.CompleteAsync(
                recordId,
                claimToken,
                new StoredResponse(
                    status,
                    body,
                    response.ContentType,
                    string.IsNullOrEmpty(location) ? null : location),
                CancellationToken.None);
        }
        catch (Exception ex)
        {
            // The response is (or will be) sent regardless; if the bookkeeping fails the claim just expires
            // with its lease and a retry executes again (for the status endpoint that is a safe 409).
            logger.LogError(ex, "Could not finish idempotency record {RecordId}", recordId);
        }
    }

    // Exactly one header value, same charset/length rule as the correlation id (log-injection safe).
    private static string? ReadKey(HttpRequest request)
    {
        var values = request.Headers[KeyHeader];
        if (values.Count != 1)
            return null;

        var value = values[0];
        return value is not null && CorrelationIdMiddleware.IsSafe(value) ? value : null;
    }

    // SHA-256 over "METHOD \n path+query \n raw body", hex. The same key on another task id or another
    // body therefore has a different hash. The body is buffered so the action can still bind it.
    // Returns null when the body is over maxBytes. The read loop counts bytes itself (Content-Length can be
    // absent or a lie, and the [RequestSizeLimit] feature is not enforced by every host), so it never buffers
    // or hashes more than maxBytes + one read.
    private static async Task<string?> HashRequestAsync(HttpRequest request, int maxBytes, CancellationToken ct)
    {
        if (request.ContentLength > maxBytes)
            return null;

        request.EnableBuffering();

        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        hash.AppendData(Encoding.UTF8.GetBytes($"{request.Method}\n{request.Path.Value}{request.QueryString.Value}\n"));

        var buffer = new byte[8192];
        long total = 0;
        int read;
        while ((read = await request.Body.ReadAsync(buffer, ct)) > 0)
        {
            total += read;
            if (total > maxBytes)
                return null;
            hash.AppendData(buffer.AsSpan(0, read));
        }

        request.Body.Position = 0; // rewind for model binding
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }

    // ProblemDetailsFactory applies CustomizeProblemDetails, so these carry the correlationId like every other error.
    private static ObjectResult Problem(HttpContext http, int status, string title, string? detail = null)
    {
        var factory = http.RequestServices.GetRequiredService<ProblemDetailsFactory>();
        var problem = factory.CreateProblemDetails(http, statusCode: status, title: title, detail: detail);
        return new ObjectResult(problem) { StatusCode = status };
    }
}
