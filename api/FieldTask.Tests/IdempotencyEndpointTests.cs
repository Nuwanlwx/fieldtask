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
using Microsoft.EntityFrameworkCore;
using Microsoft.AspNetCore.Mvc;

namespace FieldTask.Tests;

// US-5 end to end on the real endpoint: PUT /api/v1/tasks/{id}/status with the [Idempotent] filter,
// real pipeline, real SQL Server, FakeClock in DI.
public class IdempotencyEndpointTests(AuthApiFactory baseFactory) : IClassFixture<AuthApiFactory>, IDisposable
{
    private readonly IdempotencyTestHost _host = new(baseFactory);

    public void Dispose() => _host.Dispose();

    private static HttpRequestMessage StatusRequest(int taskId, TaskStatusEnum status, byte[] rowVersion, string? key)
    {
        var request = new HttpRequestMessage(HttpMethod.Put, $"/api/v1/tasks/{taskId}/status")
        {
            Content = new StringContent(
                JsonSerializer.Serialize(new ChangeTaskStatusDto(status, rowVersion), ApiTestJson.Options),
                Encoding.UTF8, "application/json"),
        };
        if (key is not null)
            request.Headers.Add("Idempotency-Key", key);
        return request;
    }

    private static string NewKey() => Guid.NewGuid().ToString();

    private static bool WasReplayed(HttpResponseMessage response) =>
        response.Headers.TryGetValues("Idempotency-Replayed", out var values) && values.Contains("true");

    private async Task<(HttpClient Client, TaskDetailDto Task)> BrunoWithTaskAsync()
    {
        var (client, login) = await _host.BrunoAsync();
        return (client, await _host.CreateAssignedTaskAsync(login.TechnicianId!.Value));
    }

    // ---- US-5.1 ----

    [Fact]
    public async Task Status_MissingIdempotencyKey_Returns400WithCorrelationId()
    {
        var (bruno, task) = await BrunoWithTaskAsync();

        var response = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key: null));

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        var problem = (await response.Content.ReadFromJsonAsync<ProblemDetails>())!;
        Assert.True(problem.Extensions.ContainsKey("correlationId"));
        // And the task was not touched.
        var current = await bruno.GetFromJsonAsync<TaskDetailDto>($"/api/v1/tasks/{task.Id}", ApiTestJson.Options);
        Assert.Equal(task.RowVersion, current!.RowVersion);
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("has space")]
    [InlineData("bad/char")]
    [InlineData("0123456789012345678901234567890123456789012345678901234567890123456789")] // 70 chars
    public async Task Status_InvalidIdempotencyKey_Returns400(string key)
    {
        var (bruno, task) = await BrunoWithTaskAsync();

        var response = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    // ---- US-5.2 ----

    [Fact]
    public async Task Status_FirstSuccessfulCall_StoresResponseAndRequestHashUnderUserAndKey()
    {
        var (bruno, login) = await _host.BrunoAsync();
        var task = await _host.CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var key = NewKey();

        var response = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));
        var body = await response.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.False(WasReplayed(response));
        var row = await _host.WithDbAsync(db => db.IdempotencyRecords.AsNoTracking().SingleAsync(r => r.Key == key));
        Assert.Equal(login.UserId, row.UserId);
        Assert.Equal(200, row.StatusCode);
        Assert.Equal(body, row.ResponseBody);                         // exact bytes the client got
        Assert.StartsWith("application/json", row.ResponseContentType);
        Assert.Matches("^[0-9a-f]{64}$", row.RequestHash);
        Assert.Equal(_host.Clock.UtcNow.AddHours(24), row.ExpiresAt);
    }

    // ---- US-5.3 ----

    [Fact]
    public async Task Status_SameKeyAndBody_ReplaysIdenticalResponseAndRunsTheActionOnce()
    {
        var (bruno, task) = await BrunoWithTaskAsync();
        var key = NewKey();

        var first = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));
        var firstBody = await first.Content.ReadAsStringAsync();
        var second = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));
        var secondBody = await second.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        Assert.False(WasReplayed(first));
        Assert.Equal(first.StatusCode, second.StatusCode);
        Assert.Equal(firstBody, secondBody);
        Assert.True(WasReplayed(second));
        Assert.Equal("application/json; charset=utf-8", second.Content.Headers.ContentType!.ToString());

        // Task modified once: the rowVersion is still the one from the first response.
        var firstTask = JsonSerializer.Deserialize<TaskDetailDto>(firstBody, ApiTestJson.Options)!;
        var current = await bruno.GetFromJsonAsync<TaskDetailDto>($"/api/v1/tasks/{task.Id}", ApiTestJson.Options);
        Assert.Equal(firstTask.RowVersion, current!.RowVersion);

        // The service ran once: one "status ... -> ..." log line for this key (the replay logs a different message).
        var executions = _host.Sink.ForKey(key).Count(e => e.MessageTemplate.Text.StartsWith("Task {TaskId} status"));
        Assert.Equal(1, executions);
    }

    // ---- US-5.4 ----

    [Fact]
    public async Task Status_SameKeyDifferentBody_Returns422AndDoesNotExecute()
    {
        var (bruno, task) = await BrunoWithTaskAsync();
        var key = NewKey();
        var first = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));
        var done = JsonSerializer.Deserialize<TaskDetailDto>(await first.Content.ReadAsStringAsync(), ApiTestJson.Options)!;

        var second = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Assigned, done.RowVersion, key));

        Assert.Equal(HttpStatusCode.UnprocessableEntity, second.StatusCode);
        var problem = (await second.Content.ReadFromJsonAsync<ProblemDetails>())!;
        Assert.True(problem.Extensions.ContainsKey("correlationId"));
        Assert.False(WasReplayed(second));
        var current = await bruno.GetFromJsonAsync<TaskDetailDto>($"/api/v1/tasks/{task.Id}", ApiTestJson.Options);
        Assert.Equal(TaskStatusEnum.Done, current!.Status); // second request did not run
    }

    [Fact]
    public async Task Status_SameKeyAndBodyOnAnotherTask_Returns422()
    {
        var (bruno, login) = await _host.BrunoAsync();
        var task1 = await _host.CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var task2 = await _host.CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var key = NewKey();
        await bruno.SendAsync(StatusRequest(task1.Id, TaskStatusEnum.Done, task1.RowVersion, key));

        // Same body, different path: the hash covers method + path + body.
        var response = await bruno.SendAsync(StatusRequest(task2.Id, TaskStatusEnum.Done, task1.RowVersion, key));

        Assert.Equal(HttpStatusCode.UnprocessableEntity, response.StatusCode);
    }

    // ---- US-5.5 ----

    [Fact]
    public async Task Status_SameKeyUsedByAnotherUser_ExecutesNormallyAndNeverReturnsTheOthersResponse()
    {
        var (bruno, brunoLogin) = await _host.BrunoAsync();
        var (chidi, chidiLogin) = await _host.ChidiAsync();
        var brunoTask = await _host.CreateAssignedTaskAsync(brunoLogin.TechnicianId!.Value);
        var chidiTask = await _host.CreateAssignedTaskAsync(chidiLogin.TechnicianId!.Value);
        var key = NewKey();

        var brunoResponse = await bruno.SendAsync(StatusRequest(brunoTask.Id, TaskStatusEnum.Done, brunoTask.RowVersion, key));
        var chidiResponse = await chidi.SendAsync(StatusRequest(chidiTask.Id, TaskStatusEnum.Done, chidiTask.RowVersion, key));

        Assert.Equal(HttpStatusCode.OK, chidiResponse.StatusCode);
        Assert.False(WasReplayed(chidiResponse));
        var chidiResult = (await chidiResponse.Content.ReadFromJsonAsync<TaskDetailDto>(ApiTestJson.Options))!;
        Assert.Equal(chidiTask.Id, chidiResult.Id);
        Assert.NotEqual(await brunoResponse.Content.ReadAsStringAsync(), await chidiResponse.Content.ReadAsStringAsync());
        Assert.Equal(2, await _host.WithDbAsync(db => db.IdempotencyRecords.CountAsync(r => r.Key == key)));
    }

    [Fact]
    public async Task Status_AnotherUserReusingMyKeyOnMyTask_GetsOwnAuthorizationResult_NotMyReplay()
    {
        var (bruno, brunoLogin) = await _host.BrunoAsync();
        var (chidi, _) = await _host.ChidiAsync();
        var task = await _host.CreateAssignedTaskAsync(brunoLogin.TechnicianId!.Value);
        var key = NewKey();
        await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));

        var response = await chidi.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode); // evaluated fresh for chidi
        Assert.False(WasReplayed(response));
    }

    // ---- US-5.6 ----

    [Fact]
    public async Task Status_KeyOlderThan24Hours_IsTreatedAsNewAndExecutesAgain()
    {
        var (bruno, task) = await BrunoWithTaskAsync();
        var key = NewKey();
        var first = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);

        _host.Clock.Advance(TimeSpan.FromHours(23));
        var withinRetention = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));
        Assert.True(WasReplayed(withinRetention));

        _host.Clock.Advance(TimeSpan.FromHours(1)); // 24 h: expired
        var afterRetention = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));

        // Executed for real: the rowVersion is stale by now (the first call bumped it), so it is a 409,
        // which a replay of the stored 200 would never be.
        Assert.False(WasReplayed(afterRetention));
        Assert.Equal(HttpStatusCode.Conflict, afterRetention.StatusCode);
    }

    // ---- US-5 "4xx is stored" (Q9 is only about 5xx) ----

    [Fact]
    public async Task Status_Conflict409_IsStoredAndReplayedWithOriginalBody()
    {
        var (bruno, task) = await BrunoWithTaskAsync();
        await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, NewKey())); // bumps rowVersion
        var key = NewKey();

        var first = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Assigned, task.RowVersion, key)); // stale
        var firstBody = await first.Content.ReadAsStringAsync();
        var second = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Assigned, task.RowVersion, key));

        Assert.Equal(HttpStatusCode.Conflict, first.StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, second.StatusCode);
        Assert.True(WasReplayed(second));
        Assert.Equal(firstBody, await second.Content.ReadAsStringAsync());
        Assert.Contains("\"current\"", firstBody);
    }

    [Fact]
    public async Task Status_Transition422_IsStoredAndReplayed()
    {
        var (bruno, task) = await BrunoWithTaskAsync();
        var key = NewKey();

        var first = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Open, task.RowVersion, key)); // technician may not set Open
        var second = await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Open, task.RowVersion, key));

        Assert.Equal(HttpStatusCode.UnprocessableEntity, first.StatusCode);
        Assert.Equal(HttpStatusCode.UnprocessableEntity, second.StatusCode);
        Assert.True(WasReplayed(second));
    }

    // ---- Gate 1 decision 12 ----

    [Fact]
    public async Task Status_IdempotencyKeyIsInTheLogScopeForTheWholeRequest_FirstExecutionAndReplay()
    {
        var (bruno, task) = await BrunoWithTaskAsync();
        var key = NewKey();

        await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));
        var afterFirst = _host.Sink.ForKey(key);
        await bruno.SendAsync(StatusRequest(task.Id, TaskStatusEnum.Done, task.RowVersion, key));
        var afterReplay = _host.Sink.ForKey(key);

        // First execution: the log line written by the service (not by the filter) carries the key.
        Assert.Contains(afterFirst, e => e.MessageTemplate.Text.StartsWith("Task {TaskId} status"));
        // Replay: the filter's own line carries it too.
        Assert.Contains(afterReplay, e => e.MessageTemplate.Text.StartsWith("Idempotent replay of key"));
        Assert.True(afterReplay.Count > afterFirst.Count);
    }

    // ---- Pipeline short-circuits never create a record ----

    [Fact]
    public async Task Status_NoToken_Returns401AndCreatesNoRecord()
    {
        var key = NewKey();

        var response = await _host.Factory.CreateClient()
            .SendAsync(StatusRequest(1, TaskStatusEnum.Done, new byte[8], key));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal(0, await _host.WithDbAsync(db => db.IdempotencyRecords.CountAsync(r => r.Key == key)));
    }

    // ---- US-5.8 / US-5.9 / US-13.2 (reviewable facts, pinned by tests) ----

    [Fact]
    public void StatusEndpoint_IsIdempotent_ButSuggestIsNot()
    {
        var status = typeof(TasksController).GetMethod(nameof(TasksController.ChangeStatus))!;
        var suggest = typeof(TasksController).GetMethod(nameof(TasksController.SuggestTask))!;

        Assert.NotNull(status.GetCustomAttribute<IdempotentAttribute>());
        Assert.Null(suggest.GetCustomAttribute<IdempotentAttribute>());
    }

    [Fact]
    public async Task Cors_ExposesIdempotencyReplayedHeader()
    {
        var request = new HttpRequestMessage(HttpMethod.Get, "/api/v1/tasks");
        request.Headers.Add("Origin", "http://localhost:4200");
        var (client, _) = await _host.BrunoAsync();

        var response = await client.SendAsync(request);

        Assert.True(response.Headers.TryGetValues("Access-Control-Expose-Headers", out var exposed));
        Assert.Contains("Idempotency-Replayed", string.Join(",", exposed!));
    }
}
