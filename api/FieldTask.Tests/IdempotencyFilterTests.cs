using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text;
using FieldTask.Api.Idempotency;
using FieldTask.Tests.TestSupport;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Tokens;

namespace FieldTask.Tests;

// The [Idempotent] filter in isolation from the status endpoint: probe endpoints (IdempotencyProbeController)
// that are slow, throw, return 5xx, etc. Real pipeline and SQL Server underneath.
public class IdempotencyFilterTests(AuthApiFactory baseFactory) : IClassFixture<AuthApiFactory>
{
    private static HttpRequestMessage Post(string action, string? key, string value = "v") =>
        WithKey(new HttpRequestMessage(HttpMethod.Post, $"/api/v1/test-idempotency/{action}")
        {
            Content = JsonContent.Create(new ProbeRequest(value)),
        }, key);

    private static HttpRequestMessage WithKey(HttpRequestMessage request, string? key)
    {
        if (key is not null)
            request.Headers.Add("Idempotency-Key", key);
        return request;
    }

    private static string NewKey() => Guid.NewGuid().ToString();

    private static bool WasReplayed(HttpResponseMessage response) =>
        response.Headers.TryGetValues("Idempotency-Replayed", out var values) && values.Contains("true");

    private static Task<int> RecordCountAsync(IdempotencyTestHost host, string key) =>
        host.WithDbAsync(db => db.IdempotencyRecords.CountAsync(r => r.Key == key));

    // ---- US-5.7: concurrency ----

    [Fact]
    public async Task SecondRequestWhileFirstRuns_Returns429WithRetryAfter1_ThenReplayAfterFirstFinishes()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (client, _) = await host.BrunoAsync();
        var key = NewKey();

        var firstTask = client.SendAsync(Post("slow", key));
        await host.Probe.Entered.WaitAsync(TimeSpan.FromSeconds(10)); // the first request is inside the action

        var second = await client.SendAsync(Post("slow", key));

        Assert.Equal(HttpStatusCode.TooManyRequests, second.StatusCode);   // Gate 1 decision 3
        Assert.Equal("1", Assert.Single(second.Headers.GetValues("Retry-After")));
        var problem = (await second.Content.ReadFromJsonAsync<ProblemDetails>())!;
        Assert.True(problem.Extensions.ContainsKey("correlationId"));

        host.Probe.Gate.SetResult();
        var first = await firstTask;
        var third = await client.SendAsync(Post("slow", key));

        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        Assert.True(WasReplayed(third));
        Assert.Equal(await first.Content.ReadAsStringAsync(), await third.Content.ReadAsStringAsync());
        Assert.Equal(1, host.Probe.Executions);
    }

    [Fact]
    public async Task ManyConcurrentIdenticalRequests_ExactlyOneExecutes()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (client, _) = await host.BrunoAsync();
        var key = NewKey();

        var responses = await Task.WhenAll(Enumerable.Range(0, 8)
            .Select(_ => Task.Run(() => client.SendAsync(Post("ok", key)))));

        Assert.Equal(1, host.Probe.Executions);
        // The winner executed; the others were still in progress (429) or already finished (replay).
        Assert.All(responses, r => Assert.Contains(r.StatusCode, new[] { HttpStatusCode.OK, HttpStatusCode.TooManyRequests }));
        Assert.Equal(1, responses.Count(r => r.StatusCode == HttpStatusCode.OK && !WasReplayed(r)));
        Assert.Equal(1, await RecordCountAsync(host, key));
    }

    [Fact]
    public async Task ReplayOfSuccess_ReturnsSameBodyAndDoesNotRunTheActionAgain()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (client, _) = await host.BrunoAsync();
        var key = NewKey();

        var first = await client.SendAsync(Post("ok", key));
        var second = await client.SendAsync(Post("ok", key));

        Assert.Equal(first.StatusCode, second.StatusCode);
        Assert.Equal(await first.Content.ReadAsStringAsync(), await second.Content.ReadAsStringAsync());
        Assert.True(WasReplayed(second));
        Assert.False(WasReplayed(first));
        Assert.Equal(1, host.Probe.Executions);
    }

    [Fact]
    public async Task ReplayOf201_KeepsLocationHeader()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (client, _) = await host.BrunoAsync();
        var key = NewKey();

        var first = await client.SendAsync(Post("created", key));
        var second = await client.SendAsync(Post("created", key));

        Assert.Equal(HttpStatusCode.Created, first.StatusCode);
        Assert.Equal(HttpStatusCode.Created, second.StatusCode);
        Assert.Equal(first.Headers.Location, second.Headers.Location);
        Assert.True(WasReplayed(second));
    }

    // ---- Lease takeover (crash) ----

    [Fact]
    public async Task RequestWithExpiredLease_TakesOverTheStuckClaim_AndExecutesAgain()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (client, _) = await host.BrunoAsync();
        var key = NewKey();

        // First request "hangs" inside the action (stands in for a server that died mid-request).
        var stuck = client.SendAsync(Post("slow", key));
        await host.Probe.Entered.WaitAsync(TimeSpan.FromSeconds(10));
        host.Clock.Advance(TimeSpan.FromSeconds(31)); // lease is 30 s

        var retry = client.SendAsync(Post("slow", key));
        await host.Probe.Entered.WaitAsync(TimeSpan.FromSeconds(10)); // the retry got in: it took the claim over

        host.Probe.Gate.SetResult();
        var retryResponse = await retry;
        await stuck;

        Assert.Equal(HttpStatusCode.OK, retryResponse.StatusCode);
        Assert.False(WasReplayed(retryResponse));
        Assert.Equal(2, host.Probe.Executions);
        Assert.Equal(1, await RecordCountAsync(host, key));
    }

    // ---- US-5.10 / Q9: failures are not stored ----

    [Fact]
    public async Task UnhandledException_Returns500_AndRetryWithSameKeyExecutesAgain()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (client, _) = await host.BrunoAsync();
        var key = NewKey();
        host.Probe.FailNext(1);

        var first = await client.SendAsync(Post("boom", key));
        Assert.Equal(HttpStatusCode.InternalServerError, first.StatusCode);
        Assert.Equal(0, await RecordCountAsync(host, key)); // claim dropped, nothing replayable

        var retry = await client.SendAsync(Post("boom", key));

        Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
        Assert.False(WasReplayed(retry));
        Assert.Equal(2, host.Probe.Executions);
    }

    [Fact]
    public async Task Response503_IsNotStored_AndRetryExecutesAgain()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (client, _) = await host.BrunoAsync();
        var key = NewKey();
        host.Probe.FailNext(1);

        var first = await client.SendAsync(Post("unavailable", key));
        var retry = await client.SendAsync(Post("unavailable", key));

        Assert.Equal(HttpStatusCode.ServiceUnavailable, first.StatusCode);
        Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
        Assert.False(WasReplayed(retry));
        Assert.Equal(2, host.Probe.Executions);
    }

    [Fact]
    public async Task Response4xx_IsStoredAndReplayed()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (client, _) = await host.BrunoAsync();
        var key = NewKey();

        var first = await client.SendAsync(Post("conflict", key));
        var second = await client.SendAsync(Post("conflict", key));

        Assert.Equal(HttpStatusCode.Conflict, first.StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, second.StatusCode);
        Assert.True(WasReplayed(second));
        Assert.Equal(await first.Content.ReadAsStringAsync(), await second.Content.ReadAsStringAsync());
        Assert.Equal(1, host.Probe.Executions);
    }

    [Fact]
    public async Task ResponseOverStorageCap_IsNotStored_AndRetryExecutesAgain()
    {
        using var host = new IdempotencyTestHost(baseFactory,
            new Dictionary<string, string?> { ["Idempotency:MaxStoredResponseBytes"] = "500" });
        var (client, _) = await host.BrunoAsync();
        var key = NewKey();

        var first = await client.SendAsync(Post("big", key));
        var second = await client.SendAsync(Post("big", key));

        Assert.Equal(HttpStatusCode.OK, first.StatusCode);          // the client still gets the full response
        Assert.True((await first.Content.ReadAsStringAsync()).Length > 2000);
        Assert.False(WasReplayed(second));
        Assert.Equal(2, host.Probe.Executions);
        Assert.Equal(0, await RecordCountAsync(host, key));          // neither execution left a record
    }

    // ---- Pipeline short-circuits never create a record ----

    [Fact]
    public async Task Forbidden403FromPolicy_CreatesNoRecord()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (bruno, _) = await host.BrunoAsync();
        var key = NewKey();

        var response = await bruno.SendAsync(Post("manager-only", key));

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.Equal(0, await RecordCountAsync(host, key));
        Assert.Equal(0, host.Probe.Executions);
    }

    [Fact]
    public async Task RateLimited429_CreatesNoRecord()
    {
        using var host = new IdempotencyTestHost(baseFactory, new Dictionary<string, string?>
        {
            ["RateLimiting:Suggest:TokenLimit"] = "1",
            ["RateLimiting:Suggest:TokensPerPeriod"] = "1",
            ["RateLimiting:Suggest:ReplenishmentPeriodSeconds"] = "3600",
        });
        var (client, _) = await host.ManagerAsync();
        var firstKey = NewKey();
        var limitedKey = NewKey();

        var first = await client.SendAsync(Post("limited", firstKey));
        var limited = await client.SendAsync(Post("limited", limitedKey));

        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
        Assert.False(limited.Headers.Contains("Idempotency-Replayed"));
        Assert.Equal(0, await RecordCountAsync(host, limitedKey)); // rejected before the filter ran
        Assert.Equal(1, host.Probe.Executions);
    }

    [Fact]
    public async Task Unauthenticated401_CreatesNoRecord()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var key = NewKey();

        var response = await host.Factory.CreateClient().SendAsync(Post("ok", key));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal(0, await RecordCountAsync(host, key));
    }

    [Fact]
    public async Task TokenWithoutUserId_Returns401LogInAgain_AndCreatesNoRecord()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var client = host.Factory.CreateClient();
        var signingKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(AuthApiFactory.TestSigningKey));
        var jwt = new JwtSecurityToken("FieldTask.Api", "FieldTask.Web",
            [new Claim(ClaimTypes.Name, "bruno"), new Claim(ClaimTypes.Role, "Technician")],
            expires: DateTime.UtcNow.AddHours(1),
            signingCredentials: new SigningCredentials(signingKey, SecurityAlgorithms.HmacSha256));
        client.DefaultRequestHeaders.Authorization =
            new AuthenticationHeaderValue("Bearer", new JwtSecurityTokenHandler().WriteToken(jwt));
        var key = NewKey();

        var response = await client.SendAsync(Post("ok", key));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        var problem = (await response.Content.ReadFromJsonAsync<ProblemDetails>())!;
        Assert.Equal("Please log in again", problem.Title);
        Assert.Equal(0, await RecordCountAsync(host, key));
        Assert.Equal(0, host.Probe.Executions);
    }

    [Fact]
    public async Task MissingKeyOnAnotherIdempotentEndpoint_Returns400_WithoutTouchingTheFilterOrAction()
    {
        // US-5.8: the filter works unchanged on any endpoint that carries the attribute.
        using var host = new IdempotencyTestHost(baseFactory);
        var (client, _) = await host.BrunoAsync();

        var response = await client.SendAsync(Post("ok", key: null));

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal(0, host.Probe.Executions);
    }

    // ---- Cleanup job (A9) ----

    [Fact]
    public async Task CleanupService_IsRegisteredAsHostedService_AndPurgesExpiredRowsOnly()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (client, _) = await host.BrunoAsync();
        var oldKey = NewKey();
        var freshKey = NewKey();
        await client.SendAsync(Post("ok", oldKey));
        host.Clock.Advance(TimeSpan.FromHours(23));
        await client.SendAsync(Post("ok", freshKey));
        host.Clock.Advance(TimeSpan.FromHours(2)); // oldKey is 25 h old, freshKey 2 h

        var cleanup = host.Factory.Services.GetServices<Microsoft.Extensions.Hosting.IHostedService>()
            .OfType<IdempotencyCleanupService>().Single();
        var purged = await cleanup.PurgeOnceAsync(CancellationToken.None);

        Assert.True(purged >= 1);
        Assert.Equal(0, await RecordCountAsync(host, oldKey));
        Assert.Equal(1, await RecordCountAsync(host, freshKey));
    }
}
