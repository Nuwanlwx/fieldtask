using FieldTask.Api.Services;

namespace FieldTask.Tests.TestSupport;

// IClock exists specifically so tests can hand services a fixed point in time instead of the
// real DateTime.UtcNow. Mutable so a test can move time forward (expiry, leases) without
// rebuilding the service under test.
public class FakeClock(DateTime utcNow) : IClock
{
    public DateTime UtcNow { get; set; } = utcNow;

    public void Advance(TimeSpan by) => UtcNow += by;
}
