using FieldTask.Api.Data;
using FieldTask.Api.Domain.Entities;
using FieldTask.Api.Idempotency;
using FieldTask.Tests.TestSupport;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace FieldTask.Tests;

// The store against real SQL Server. Each "request" gets its own DbContext, like a real request scope.
public class IdempotencyStoreTests : IDisposable
{
    private static readonly DateTime Start = new(2026, 12, 25, 10, 0, 0, DateTimeKind.Utc);
    private const string Hash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private const string OtherHash = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    private readonly SqlServerTestDatabase _testDb = new();
    private readonly FakeClock _clock = new(Start);
    private readonly IdempotencyOptions _options = new();
    private readonly int _userA;
    private readonly int _userB;

    public IdempotencyStoreTests()
    {
        using var db = _testDb.CreateContext();
        var a = new User { Username = "a", PasswordHash = "x", Role = "Technician" };
        var b = new User { Username = "b", PasswordHash = "x", Role = "Technician" };
        db.Users.AddRange(a, b);
        db.SaveChanges();
        _userA = a.Id;
        _userB = b.Id;
    }

    public void Dispose() => _testDb.Dispose();

    private IdempotencyStore NewStore(FieldTaskDbContext? db = null) =>
        new(db ?? _testDb.CreateContext(), _clock, Options.Create(_options));

    private static StoredResponse Ok(string body = "{\"id\":1}") =>
        new(200, body, "application/json; charset=utf-8", null);

    [Fact]
    public async Task TryBegin_NewKey_StartsAndStoresInProgressRecord()
    {
        var begin = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);

        Assert.Equal(IdempotencyOutcome.Started, begin.Outcome);
        await using var db = _testDb.CreateContext();
        var row = await db.IdempotencyRecords.SingleAsync();
        Assert.Equal(begin.RecordId, row.Id);
        Assert.Equal(_userA, row.UserId);
        Assert.Equal("k1", row.Key);
        Assert.Equal(Hash, row.RequestHash);
        Assert.Null(row.StatusCode);
        Assert.Equal(Start, row.CreatedAt);
        Assert.Equal(Start.AddHours(24), row.ExpiresAt);                 // Q7: 24 h retention
        Assert.Equal(Start.AddSeconds(_options.LeaseSeconds), row.LockedUntil);
    }

    [Fact]
    public async Task TryBegin_DoesNotLeaveTrackedEntitiesInTheContext()
    {
        await using var db = _testDb.CreateContext();
        var store = NewStore(db);

        await store.TryBeginAsync(_userA, "k1", Hash, CancellationToken.None); // insert path
        await store.TryBeginAsync(_userA, "k1", Hash, CancellationToken.None); // existing row path

        Assert.Empty(db.ChangeTracker.Entries());
    }

    [Fact]
    public async Task CompleteThenTryBegin_ReplaysStoredResponse()
    {
        var first = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        var stored = new StoredResponse(201, "{\"id\":7}", "application/json; charset=utf-8", "/api/v1/tasks/7");
        await NewStore().CompleteAsync(first.RecordId!.Value, first.ClaimToken!.Value, stored, CancellationToken.None);

        var again = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);

        Assert.Equal(IdempotencyOutcome.Replay, again.Outcome);
        Assert.Equal(stored, again.Response);
    }

    [Fact]
    public async Task TryBegin_SameKeyDifferentHash_ReturnsHashMismatch()
    {
        var first = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        await NewStore().CompleteAsync(first.RecordId!.Value, first.ClaimToken!.Value, Ok(), CancellationToken.None);

        var again = await NewStore().TryBeginAsync(_userA, "k1", OtherHash, CancellationToken.None);

        Assert.Equal(IdempotencyOutcome.HashMismatch, again.Outcome);
    }

    [Fact]
    public async Task TryBegin_SameKeyOtherUser_StartsNewAndNeverReplaysTheOthersResponse()
    {
        var first = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        await NewStore().CompleteAsync(first.RecordId!.Value, first.ClaimToken!.Value, Ok("secret of A"), CancellationToken.None);

        var other = await NewStore().TryBeginAsync(_userB, "k1", Hash, CancellationToken.None);

        Assert.Equal(IdempotencyOutcome.Started, other.Outcome);
        Assert.Null(other.Response);
        Assert.NotEqual(first.RecordId, other.RecordId);
    }

    [Fact]
    public async Task TryBegin_AfterRetention_TreatsKeyAsNew()
    {
        var first = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        await NewStore().CompleteAsync(first.RecordId!.Value, first.ClaimToken!.Value, Ok("old"), CancellationToken.None);

        _clock.Advance(TimeSpan.FromHours(23));
        Assert.Equal(IdempotencyOutcome.Replay,
            (await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None)).Outcome);

        _clock.Advance(TimeSpan.FromHours(1)); // exactly 24 h: expired
        var afterExpiry = await NewStore().TryBeginAsync(_userA, "k1", OtherHash, CancellationToken.None);

        Assert.Equal(IdempotencyOutcome.Started, afterExpiry.Outcome); // not a mismatch, not a replay
        await using var db = _testDb.CreateContext();
        var row = await db.IdempotencyRecords.SingleAsync();           // old row replaced, not duplicated
        Assert.Equal(afterExpiry.RecordId, row.Id);
        Assert.Null(row.StatusCode);
        Assert.Equal(OtherHash, row.RequestHash);
    }

    [Fact]
    public async Task TryBegin_WhileOtherRequestInProgress_ReturnsInProgress()
    {
        await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);

        var second = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);

        Assert.Equal(IdempotencyOutcome.InProgress, second.Outcome);
    }

    [Fact]
    public async Task TryBegin_ManyConcurrentRequestsSameKey_ExactlyOneStarts()
    {
        var results = await Task.WhenAll(Enumerable.Range(0, 12).Select(_ =>
            Task.Run(() => NewStore().TryBeginAsync(_userA, "race", Hash, CancellationToken.None))));

        Assert.Equal(1, results.Count(r => r.Outcome == IdempotencyOutcome.Started));
        Assert.All(results.Where(r => r.Outcome != IdempotencyOutcome.Started),
            r => Assert.Equal(IdempotencyOutcome.InProgress, r.Outcome));
        await using var db = _testDb.CreateContext();
        Assert.Equal(1, await db.IdempotencyRecords.CountAsync());
    }

    [Fact]
    public async Task TryBegin_LeaseExpired_TakesOverTheCrashedRequest()
    {
        var crashed = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        _clock.Advance(TimeSpan.FromSeconds(_options.LeaseSeconds - 1));
        Assert.Equal(IdempotencyOutcome.InProgress,
            (await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None)).Outcome);

        _clock.Advance(TimeSpan.FromSeconds(1)); // lease over
        var retry = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);

        Assert.Equal(IdempotencyOutcome.Started, retry.Outcome);
        Assert.Equal(crashed.RecordId, retry.RecordId);                  // same row, new lease
        await using var db = _testDb.CreateContext();
        var row = await db.IdempotencyRecords.SingleAsync();
        Assert.Equal(_clock.UtcNow.AddSeconds(_options.LeaseSeconds), row.LockedUntil);
    }

    [Fact]
    public async Task TryBegin_ConcurrentTakeoverOfExpiredLease_ExactlyOneWins()
    {
        await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        _clock.Advance(TimeSpan.FromSeconds(_options.LeaseSeconds + 1));

        var results = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ =>
            Task.Run(() => NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None))));

        Assert.Equal(1, results.Count(r => r.Outcome == IdempotencyOutcome.Started));
    }

    [Fact]
    public async Task Abandon_DeletesInProgressClaim_SoRetryStartsAgain()
    {
        var first = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);

        await NewStore().AbandonAsync(first.RecordId!.Value, first.ClaimToken!.Value, CancellationToken.None);
        var retry = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);

        Assert.Equal(IdempotencyOutcome.Started, retry.Outcome);
    }

    [Fact]
    public async Task Abandon_DoesNotDeleteACompletedRecord()
    {
        var first = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        await NewStore().CompleteAsync(first.RecordId!.Value, first.ClaimToken!.Value, Ok(), CancellationToken.None);

        await NewStore().AbandonAsync(first.RecordId!.Value, first.ClaimToken!.Value, CancellationToken.None);

        Assert.Equal(IdempotencyOutcome.Replay,
            (await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None)).Outcome);
    }

    // ---- Claim fencing (security S3 / code review CR-S1) ----

    [Fact]
    public async Task Takeover_GetsANewClaimToken()
    {
        var crashed = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        _clock.Advance(TimeSpan.FromSeconds(_options.LeaseSeconds));

        var retry = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);

        Assert.Equal(crashed.RecordId, retry.RecordId);
        Assert.NotEqual(crashed.ClaimToken, retry.ClaimToken);
        await using var db = _testDb.CreateContext();
        Assert.Equal(retry.ClaimToken, (await db.IdempotencyRecords.SingleAsync()).ClaimToken);
    }

    [Fact]
    public async Task Abandon_ByStaleOwner_DoesNotDeleteTheTakeoversClaim()
    {
        var stale = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        _clock.Advance(TimeSpan.FromSeconds(_options.LeaseSeconds));
        var takeover = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);

        await NewStore().AbandonAsync(stale.RecordId!.Value, stale.ClaimToken!.Value, CancellationToken.None);

        // Still claimed by the takeover: a third request must see "in progress", not start a second execution.
        Assert.Equal(IdempotencyOutcome.InProgress,
            (await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None)).Outcome);
        await using var db = _testDb.CreateContext();
        Assert.Equal(takeover.ClaimToken, (await db.IdempotencyRecords.SingleAsync()).ClaimToken);
    }

    [Fact]
    public async Task Complete_ByStaleOwner_DoesNotOverwriteTheTakeoversClaim()
    {
        var stale = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        _clock.Advance(TimeSpan.FromSeconds(_options.LeaseSeconds));
        var takeover = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);

        await NewStore().CompleteAsync(stale.RecordId!.Value, stale.ClaimToken!.Value, Ok("from the stale owner"), CancellationToken.None);

        await using var db = _testDb.CreateContext();
        var row = await db.IdempotencyRecords.SingleAsync();
        Assert.Null(row.StatusCode);           // still in progress, owned by the takeover
        Assert.Null(row.ResponseBody);

        await NewStore().CompleteAsync(takeover.RecordId!.Value, takeover.ClaimToken!.Value, Ok("from the owner"), CancellationToken.None);
        var replay = await NewStore().TryBeginAsync(_userA, "k1", Hash, CancellationToken.None);
        Assert.Equal("from the owner", replay.Response!.Body);
    }

    // ---- Key collation (security N1) ----

    [Fact]
    public async Task TryBegin_KeysDifferingOnlyByCase_AreSeparateKeys()
    {
        var lower = await NewStore().TryBeginAsync(_userA, "abc", Hash, CancellationToken.None);
        await NewStore().CompleteAsync(lower.RecordId!.Value, lower.ClaimToken!.Value, Ok("lower"), CancellationToken.None);

        var upper = await NewStore().TryBeginAsync(_userA, "ABC", OtherHash, CancellationToken.None);

        Assert.Equal(IdempotencyOutcome.Started, upper.Outcome);   // not a replay, not a hash mismatch
        Assert.NotEqual(lower.RecordId, upper.RecordId);
        await using var db = _testDb.CreateContext();
        Assert.Equal(2, await db.IdempotencyRecords.CountAsync());
    }

    [Fact]
    public async Task PurgeExpired_DeletesOnlyExpiredRows()
    {
        await NewStore().TryBeginAsync(_userA, "old", Hash, CancellationToken.None);
        _clock.Advance(TimeSpan.FromHours(20));
        await NewStore().TryBeginAsync(_userA, "newer", Hash, CancellationToken.None);
        _clock.Advance(TimeSpan.FromHours(5)); // "old" is 25 h old, "newer" 5 h

        var purged = await NewStore().PurgeExpiredAsync(_clock.UtcNow, CancellationToken.None);

        Assert.Equal(1, purged);
        await using var db = _testDb.CreateContext();
        Assert.Equal(["newer"], await db.IdempotencyRecords.Select(r => r.Key).ToListAsync());
    }

    [Fact]
    public async Task PurgeExpired_MoreThanOneBatch_DeletesAllExpired()
    {
        await using (var db = _testDb.CreateContext())
        {
            // 2 500 expired rows = three batches of up to 1 000; plus one live row that must survive.
            db.IdempotencyRecords.AddRange(Enumerable.Range(0, 2500).Select(i => Row($"expired-{i}", Start.AddHours(-1))));
            db.IdempotencyRecords.Add(Row("live", Start.AddHours(1)));
            await db.SaveChangesAsync();
        }

        var purged = await NewStore().PurgeExpiredAsync(Start, CancellationToken.None);

        Assert.Equal(2500, purged);
        await using var check = _testDb.CreateContext();
        Assert.Equal(["live"], await check.IdempotencyRecords.Select(r => r.Key).ToListAsync());
    }

    private IdempotencyRecord Row(string key, DateTime expiresAt) => new()
    {
        UserId = _userA,
        Key = key,
        RequestHash = Hash,
        StatusCode = 200,
        CreatedAt = Start.AddHours(-30),
        ExpiresAt = expiresAt,
        LockedUntil = Start.AddHours(-30),
    };
}
