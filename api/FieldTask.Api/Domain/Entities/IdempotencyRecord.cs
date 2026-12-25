namespace FieldTask.Api.Domain.Entities;

// One row per (user, Idempotency-Key). Written "claim first": the row is inserted with
// StatusCode = null (in progress) before the action runs, so the unique (UserId, Key) index decides
// which of several concurrent identical requests executes. See IdempotencyStore.
public class IdempotencyRecord
{
    public long Id { get; set; }

    // From the validated token, never from the request, so one user can't read another's response.
    public int UserId { get; set; }

    public string Key { get; set; } = string.Empty;

    // SHA-256 hex of "METHOD \n path+query \n body": the same key on another task or body is a mismatch.
    public string RequestHash { get; set; } = string.Empty;

    // Null = in progress.
    public int? StatusCode { get; set; }
    public string? ResponseBody { get; set; }
    public string? ResponseContentType { get; set; }
    public string? ResponseLocation { get; set; }

    public DateTime CreatedAt { get; set; }
    public DateTime ExpiresAt { get; set; }

    // While StatusCode is null and this is in the future, the request is considered alive. Once it
    // passes (the server crashed mid-request) another request may take the record over.
    public DateTime LockedUntil { get; set; }

    // Fencing token: a new value on every claim and takeover. Complete/Abandon only act on a row that still
    // carries the caller's token, so a request that lost its lease can't touch the takeover's claim.
    public Guid ClaimToken { get; set; }
}
