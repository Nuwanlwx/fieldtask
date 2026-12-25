using FieldTask.Api.Services;
using Microsoft.Extensions.Options;

namespace FieldTask.Api.Idempotency;

// Bounds the size of the IdempotencyRecords table. Correctness does not depend on it: expired rows are
// also treated as absent on access (IdempotencyStore.TryBeginAsync). Deletes are idempotent, so
// running one copy per replica is safe.
public class IdempotencyCleanupService(
    IServiceScopeFactory scopeFactory,
    IClock clock,
    IOptions<IdempotencyOptions> options,
    ILogger<IdempotencyCleanupService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(options.Value.CleanupIntervalMinutes));

        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken))
                await PurgeOnceAsync(stoppingToken);
        }
        catch (OperationCanceledException)
        {
            // Host is shutting down.
        }
    }

    // One tick. Public so tests can run it without waiting an hour. Never throws (except on shutdown):
    // a failed purge must not take the host down; the next tick tries again.
    public async Task<int> PurgeOnceAsync(CancellationToken ct)
    {
        try
        {
            // The store is scoped (it uses the scoped DbContext): a new scope per tick.
            using var scope = scopeFactory.CreateScope();
            var store = scope.ServiceProvider.GetRequiredService<IIdempotencyStore>();

            var deleted = await store.PurgeExpiredAsync(clock.UtcNow, ct);
            if (deleted > 0)
                logger.LogInformation("Purged {Count} expired idempotency records", deleted);
            return deleted;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogError(ex, "Idempotency cleanup failed; will retry on the next tick");
            return 0;
        }
    }
}
