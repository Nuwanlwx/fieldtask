using System.Net;
using FieldTask.Tests.TestSupport;

namespace FieldTask.Tests;

// Program.cs uses preserveStaticLogger: true, which leaves the static Log.Logger silent. The request summary
// middleware falls back to that static logger unless it is pointed at the host's logger, so this test pins it.
public class RequestLoggingTests(AuthApiFactory baseFactory) : IClassFixture<AuthApiFactory>, IDisposable
{
    private readonly IdempotencyTestHost _host = new(baseFactory);

    public void Dispose() => _host.Dispose();

    [Fact]
    public async Task Request_WritesTheSerilogSummaryLineToTheHostsSinks()
    {
        var (client, _) = await _host.ManagerAsync();

        var response = await client.GetAsync("/api/v1/tasks");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var summary = _host.Sink.Events.Where(e =>
            e.MessageTemplate.Text.StartsWith("HTTP ") && e.MessageTemplate.Text.Contains("responded")).ToList();
        Assert.Contains(summary, e => e.RenderMessage().Contains("/api/v1/tasks") && e.RenderMessage().Contains("responded 200"));
    }
}
