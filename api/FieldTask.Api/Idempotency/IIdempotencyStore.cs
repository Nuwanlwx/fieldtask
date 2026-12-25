namespace FieldTask.Api.Idempotency;

// What a finished request returned, as stored for replay.
public record StoredResponse(int StatusCode, string? Body, string? ContentType, string? Location);

public enum IdempotencyOutcome
{
    Started,       // this request owns the key and must execute, then Complete or Abandon
    Replay,        // finished earlier with the same request: send the stored response
    HashMismatch,  // key already used for a different request
    InProgress,    // another request with this key is still running
}

// Started carries the record id and the claim token the owner must present to Complete/Abandon.
public record IdempotencyBegin(
    IdempotencyOutcome Outcome, long? RecordId = null, StoredResponse? Response = null, Guid? ClaimToken = null)
{
    public static IdempotencyBegin Started(long recordId, Guid claimToken) =>
        new(IdempotencyOutcome.Started, recordId, ClaimToken: claimToken);
    public static IdempotencyBegin Replay(StoredResponse response) => new(IdempotencyOutcome.Replay, Response: response);
    public static IdempotencyBegin HashMismatch() => new(IdempotencyOutcome.HashMismatch);
    public static IdempotencyBegin InProgress() => new(IdempotencyOutcome.InProgress);
}

// Persistence for the [Idempotent] filter (SRP: the filter speaks HTTP, the store speaks SQL).
// Implementations must not leave tracked entities in the shared DbContext.
public interface IIdempotencyStore
{
    Task<IdempotencyBegin> TryBeginAsync(int userId, string key, string requestHash, CancellationToken ct);

    // Both only act while the row still carries claimToken (and is unfinished): a stale owner is a no-op.
    Task CompleteAsync(long recordId, Guid claimToken, StoredResponse response, CancellationToken ct);

    // Deletes the claim so a retry with the same key executes again (5xx, crash, oversized response).
    Task AbandonAsync(long recordId, Guid claimToken, CancellationToken ct);

    // Deletes expired rows in batches; returns how many were deleted.
    Task<int> PurgeExpiredAsync(DateTime now, CancellationToken ct);
}
