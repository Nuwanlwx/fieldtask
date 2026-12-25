using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text;
using System.Text.Json;
using FieldTask.Api.Controllers;
using FieldTask.Api.Domain.Enums;
using FieldTask.Api.Dtos;
using FieldTask.Api.Idempotency;
using FieldTask.Tests.TestSupport;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace FieldTask.Tests;

// Abuse limits on the status endpoint (security S1 body size, S2 rate limit; code review CR-S2).
public class StatusEndpointLimitsTests(AuthApiFactory baseFactory) : IClassFixture<AuthApiFactory>
{
    private static HttpRequestMessage StatusRequest(int taskId, string json, string key) =>
        new(HttpMethod.Put, $"/api/v1/tasks/{taskId}/status")
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
            Headers = { { "Idempotency-Key", key } },
        };

    private static string ValidBody(TaskDetailDto task) =>
        JsonSerializer.Serialize(new ChangeTaskStatusDto(TaskStatusEnum.Done, task.RowVersion), ApiTestJson.Options);

    // A body of unknown length (sent chunked): Content-Length is absent, so only the read loop can cap it.
    private sealed class UnknownLengthContent(byte[] bytes) : HttpContent
    {
        protected override Task SerializeToStreamAsync(Stream stream, System.Net.TransportContext? context) =>
            stream.WriteAsync(bytes).AsTask();

        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }
    }

    // ---- Body cap ----

    [Fact]
    public void ChangeStatus_HasARequestSizeLimitAttribute()
    {
        // TestServer does not enforce [RequestSizeLimit] (Kestrel does), so pin that the attribute is present.
        var action = typeof(TasksController).GetMethod(nameof(TasksController.ChangeStatus))!;

        var limit = action.GetCustomAttribute<RequestSizeLimitAttribute>();

        Assert.NotNull(limit);
    }

    [Fact]
    public async Task ChangeStatus_OversizeBody_Returns413_AndNothingIsClaimedOrChanged()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (bruno, login) = await host.BrunoAsync();
        var task = await host.CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var key = Guid.NewGuid().ToString();
        var oversize = $"{{\"status\":\"Done\",\"rowVersion\":\"{Convert.ToBase64String(task.RowVersion)}\",\"pad\":\"{new string('x', 20 * 1024)}\"}}";

        var response = await bruno.SendAsync(StatusRequest(task.Id, oversize, key));

        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, response.StatusCode);
        var problem = (await response.Content.ReadFromJsonAsync<ProblemDetails>())!;
        Assert.True(problem.Extensions.ContainsKey("correlationId"));
        Assert.Equal(0, await host.WithDbAsync(db => db.IdempotencyRecords.CountAsync(r => r.Key == key)));
        var after = (await bruno.GetFromJsonAsync<TaskDetailDto>($"/api/v1/tasks/{task.Id}", ApiTestJson.Options))!;
        Assert.Equal(task.RowVersion, after.RowVersion);
        Assert.Equal(task.Status, after.Status);
    }

    [Fact]
    public async Task ChangeStatus_NormalBody_StillWorks()
    {
        using var host = new IdempotencyTestHost(baseFactory);
        var (bruno, login) = await host.BrunoAsync();
        var task = await host.CreateAssignedTaskAsync(login.TechnicianId!.Value);

        var response = await bruno.SendAsync(StatusRequest(task.Id, ValidBody(task), Guid.NewGuid().ToString()));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Fact]
    public async Task IdempotentAction_BodyWithoutContentLength_IsCappedWhileReading_Returns413_NoRecord_NoExecution()
    {
        using var host = new IdempotencyTestHost(baseFactory, new() { ["Idempotency:MaxRequestBytes"] = "200" });
        var (client, _) = await host.BrunoAsync();
        var key = Guid.NewGuid().ToString();
        var request = new HttpRequestMessage(HttpMethod.Post, "/api/v1/test-idempotency/ok")
        {
            Content = new UnknownLengthContent(Encoding.UTF8.GetBytes($"{{\"value\":\"{new string('x', 5000)}\"}}")),
            Headers = { { "Idempotency-Key", key } },
        };
        request.Content.Headers.ContentType = new("application/json");

        var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, response.StatusCode);
        Assert.Equal(0, host.Probe.Executions);
        Assert.Equal(0, await host.WithDbAsync(db => db.IdempotencyRecords.CountAsync(r => r.Key == key)));
    }

    [Fact]
    public async Task IdempotentAction_BodyWithinTheCap_Executes()
    {
        using var host = new IdempotencyTestHost(baseFactory, new() { ["Idempotency:MaxRequestBytes"] = "200" });
        var (client, _) = await host.BrunoAsync();

        var request = new HttpRequestMessage(HttpMethod.Post, "/api/v1/test-idempotency/ok")
        {
            Content = JsonContent.Create(new ProbeRequest("small")),
            Headers = { { "Idempotency-Key", Guid.NewGuid().ToString() } },
        };

        var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(1, host.Probe.Executions);
    }

    // ---- Rate limit ----

    [Fact]
    public async Task ChangeStatus_OverTheUserLimit_Returns429WithRetryAfter_AndTheRejectedCallCreatesNoRecord()
    {
        using var host = new IdempotencyTestHost(baseFactory, new()
        {
            ["RateLimiting:Status:TokenLimit"] = "2",
            ["RateLimiting:Status:TokensPerPeriod"] = "2",
            ["RateLimiting:Status:ReplenishmentPeriodSeconds"] = "3600", // no refill during the test
        });
        var (bruno, brunoLogin) = await host.BrunoAsync();
        var (chidi, chidiLogin) = await host.ChidiAsync();
        var brunoTask = await host.CreateAssignedTaskAsync(brunoLogin.TechnicianId!.Value);
        var chidiTask = await host.CreateAssignedTaskAsync(chidiLogin.TechnicianId!.Value);
        var rejectedKey = Guid.NewGuid().ToString();

        // Done is rejected as 409 after the first success (stale rowVersion): either way they spend a token.
        var first = await bruno.SendAsync(StatusRequest(brunoTask.Id, ValidBody(brunoTask), Guid.NewGuid().ToString()));
        var second = await bruno.SendAsync(StatusRequest(brunoTask.Id, ValidBody(brunoTask), Guid.NewGuid().ToString()));
        var third = await bruno.SendAsync(StatusRequest(brunoTask.Id, ValidBody(brunoTask), rejectedKey));
        var otherUser = await chidi.SendAsync(StatusRequest(chidiTask.Id, ValidBody(chidiTask), Guid.NewGuid().ToString()));

        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, second.StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, third.StatusCode);
        Assert.NotNull(third.Headers.RetryAfter);
        var problem = (await third.Content.ReadFromJsonAsync<ProblemDetails>())!;
        Assert.Equal(429, problem.Status);
        Assert.True(problem.Extensions.ContainsKey("correlationId"));
        Assert.Equal(0, await host.WithDbAsync(db => db.IdempotencyRecords.CountAsync(r => r.Key == rejectedKey)));
        Assert.Equal(HttpStatusCode.OK, otherUser.StatusCode); // per user, not global
    }

    [Fact]
    public async Task OtherEndpoints_AreNotUnderTheStatusLimit()
    {
        using var host = new IdempotencyTestHost(baseFactory, new()
        {
            ["RateLimiting:Status:TokenLimit"] = "1",
            ["RateLimiting:Status:TokensPerPeriod"] = "1",
            ["RateLimiting:Status:ReplenishmentPeriodSeconds"] = "3600",
        });
        var (bruno, _) = await host.BrunoAsync();

        for (var i = 0; i < 4; i++)
            Assert.Equal(HttpStatusCode.OK, (await bruno.GetAsync("/api/v1/tasks")).StatusCode);
    }
}
