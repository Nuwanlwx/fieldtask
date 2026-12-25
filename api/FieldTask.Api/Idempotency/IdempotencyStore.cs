using FieldTask.Api.Data;
using FieldTask.Api.Domain.Entities;
using FieldTask.Api.Services;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace FieldTask.Api.Idempotency;

public class IdempotencyStore(
    FieldTaskDbContext db,
    IClock clock,
    IOptions<IdempotencyOptions> options) : IIdempotencyStore
{
    // SQL Server error numbers for "duplicate key" (unique index / unique constraint).
    private const int UniqueIndexViolation = 2601;
    private const int UniqueConstraintViolation = 2627;

    // Rows deleted per statement, so a big backlog never holds a long lock.
    private const int PurgeBatchSize = 1000;

    // Each round either decides the outcome or loses a race to another request and re-reads.
    // Bounded so a pathological churn can't loop; running out of rounds is reported as InProgress (retryable 429).
    private const int MaxRounds = 5;

    private readonly IdempotencyOptions _options = options.Value;

    public async Task<IdempotencyBegin> TryBeginAsync(int userId, string key, string requestHash, CancellationToken ct)
    {
        for (var round = 0; round < MaxRounds; round++)
        {
            var now = clock.UtcNow;

            // Projection + AsNoTracking: nothing from here ends up in the change tracker.
            var existing = await db.IdempotencyRecords
                .AsNoTracking()
                .Where(r => r.UserId == userId && r.Key == key)
                .Select(r => new
                {
                    r.Id,
                    r.RequestHash,
                    r.StatusCode,
                    r.ResponseBody,
                    r.ResponseContentType,
                    r.ResponseLocation,
                    r.ExpiresAt,
                    r.LockedUntil,
                })
                .FirstOrDefaultAsync(ct);

            if (existing is not null && existing.ExpiresAt <= now)
            {
                // Lazy expiry: correctness never depends on the cleanup job being on time. Conditional on
                // ExpiresAt so we can't delete a row another request has just replaced.
                await db.IdempotencyRecords
                    .Where(r => r.Id == existing.Id && r.ExpiresAt <= now)
                    .ExecuteDeleteAsync(ct);
                existing = null;
            }

            if (existing is null)
            {
                var claimToken = Guid.NewGuid();
                var recordId = await TryInsertClaimAsync(userId, key, requestHash, claimToken, now, ct);
                if (recordId is not null)
                    return IdempotencyBegin.Started(recordId.Value, claimToken);

                continue; // lost the race on the unique index: re-read what the winner wrote
            }

            if (existing.RequestHash != requestHash)
                return IdempotencyBegin.HashMismatch();

            if (existing.StatusCode is { } statusCode)
                return IdempotencyBegin.Replay(new StoredResponse(
                    statusCode, existing.ResponseBody, existing.ResponseContentType, existing.ResponseLocation));

            if (existing.LockedUntil > now)
                return IdempotencyBegin.InProgress();

            // In progress but the lease ran out: the request that claimed it most likely died. Take it over;
            // the WHERE makes sure only one takeover wins.
            // A new claim token fences the previous owner out: if it is merely slow, its Complete/Abandon no longer match.
            var leaseEnd = now.AddSeconds(_options.LeaseSeconds);
            var takeoverToken = Guid.NewGuid();
            var taken = await db.IdempotencyRecords
                .Where(r => r.Id == existing.Id && r.StatusCode == null && r.LockedUntil <= now)
                .ExecuteUpdateAsync(s => s
                    .SetProperty(r => r.LockedUntil, leaseEnd)
                    .SetProperty(r => r.ClaimToken, takeoverToken), ct);

            if (taken == 1)
                return IdempotencyBegin.Started(existing.Id, takeoverToken);
            // else: it completed, was abandoned or was taken by someone else in between: re-read.
        }

        return IdempotencyBegin.InProgress();
    }

    public async Task CompleteAsync(long recordId, Guid claimToken, StoredResponse response, CancellationToken ct) =>
        await db.IdempotencyRecords
            .Where(r => r.Id == recordId && r.ClaimToken == claimToken && r.StatusCode == null)
            .ExecuteUpdateAsync(s => s
                .SetProperty(r => r.StatusCode, response.StatusCode)
                .SetProperty(r => r.ResponseBody, response.Body)
                .SetProperty(r => r.ResponseContentType, response.ContentType)
                .SetProperty(r => r.ResponseLocation, response.Location), ct);

    // Only the owner's unfinished claim is deleted: a completed record, or a takeover's claim, must never
    // disappear because of a late abandon.
    public async Task AbandonAsync(long recordId, Guid claimToken, CancellationToken ct) =>
        await db.IdempotencyRecords
            .Where(r => r.Id == recordId && r.ClaimToken == claimToken && r.StatusCode == null)
            .ExecuteDeleteAsync(ct);

    public async Task<int> PurgeExpiredAsync(DateTime now, CancellationToken ct)
    {
        var total = 0;
        int deleted;
        do
        {
            deleted = await db.IdempotencyRecords
                .Where(r => r.ExpiresAt <= now)
                .OrderBy(r => r.Id)
                .Take(PurgeBatchSize)
                .ExecuteDeleteAsync(ct);
            total += deleted;
        }
        while (deleted == PurgeBatchSize);

        return total;
    }

    // Returns the new record id, or null if another request already holds (UserId, Key).
    private async Task<long?> TryInsertClaimAsync(
        int userId, string key, string requestHash, Guid claimToken, DateTime now, CancellationToken ct)
    {
        var record = new IdempotencyRecord
        {
            UserId = userId,
            Key = key,
            RequestHash = requestHash,
            StatusCode = null,
            CreatedAt = now,
            ExpiresAt = now.AddHours(_options.RetentionHours),
            LockedUntil = now.AddSeconds(_options.LeaseSeconds),
            ClaimToken = claimToken,
        };

        db.IdempotencyRecords.Add(record);
        try
        {
            await db.SaveChangesAsync(ct);
            return record.Id;
        }
        catch (DbUpdateException ex) when (ex.InnerException is SqlException
        {
            Number: UniqueIndexViolation or UniqueConstraintViolation
        })
        {
            return null;
        }
        finally
        {
            // Never leave the entity (Added, or Added after a failed save) in the shared context:
            // the action's own SaveChanges would try to insert it again.
            db.Entry(record).State = EntityState.Detached;
        }
    }
}
