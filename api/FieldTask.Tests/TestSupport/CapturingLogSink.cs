using System.Collections.Concurrent;
using Serilog.Core;
using Serilog.Events;

namespace FieldTask.Tests.TestSupport;

// Registered in DI as an ILogEventSink: Program.cs calls ReadFrom.Services, so Serilog picks it up and the
// test can assert on what the real pipeline logged (message template + properties from the LogContext).
public sealed class CapturingLogSink : ILogEventSink
{
    private readonly ConcurrentQueue<LogEvent> _events = new();

    public void Emit(LogEvent logEvent) => _events.Enqueue(logEvent);

    public IReadOnlyList<LogEvent> Events => _events.ToArray();

    // Events whose LogContext carries IdempotencyKey = key.
    public IReadOnlyList<LogEvent> ForKey(string key) =>
        Events.Where(e => e.Properties.TryGetValue("IdempotencyKey", out var v)
                          && v is ScalarValue { Value: string s } && s == key).ToList();
}
