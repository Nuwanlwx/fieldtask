using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using FieldTask.Api.Domain.Enums;
using FieldTask.Api.Dtos;
using FieldTask.Tests.TestSupport;

namespace FieldTask.Tests;

// The assign endpoint is the first user of the shared 409 helper; these also pin its other outcomes.
public class ConflictResultsTests(AuthApiFactory factory) : IClassFixture<AuthApiFactory>
{
    private static readonly JsonSerializerOptions Json = ApiTestJson.Options;

    private async Task<(HttpClient Manager, TaskDetailDto Task)> NewTaskAsync(string title)
    {
        var client = factory.CreateClient();
        await AuthApiFactory.AuthenticateAsManagerAsync(client);
        var created = await client.PostAsJsonAsync("/api/v1/tasks", new CreateTaskDto(title, 2), Json);
        return (client, (await created.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!);
    }

    private async Task<int> TechnicianIdAsync(string user) =>
        (await AuthApiFactory.LoginAsync(factory.CreateClient(), user, "tech123")).TechnicianId!.Value;

    [Fact]
    public async Task Assign_StaleRowVersion_Returns409WithCorrelationIdAndCurrent()
    {
        var (client, task) = await NewTaskAsync("Assign conflict");
        var techId = await TechnicianIdAsync("bruno");
        await client.PutAsJsonAsync($"/api/v1/tasks/{task.Id}/assign", new AssignTaskDto(techId, task.RowVersion), Json);

        var response = await client.PutAsJsonAsync(
            $"/api/v1/tasks/{task.Id}/assign", new AssignTaskDto(techId, task.RowVersion), Json); // stale now

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.Equal("Concurrency conflict", body.RootElement.GetProperty("title").GetString());
        Assert.Equal(409, body.RootElement.GetProperty("status").GetInt32());
        Assert.True(body.RootElement.TryGetProperty("correlationId", out _));
        var current = body.RootElement.GetProperty("current");
        Assert.Equal(task.Id, current.GetProperty("id").GetInt32());
        Assert.Equal(techId, current.GetProperty("technicianId").GetInt32());
        Assert.NotEqual(Convert.ToBase64String(task.RowVersion), current.GetProperty("rowVersion").GetString());
    }

    [Fact]
    public async Task Assign_Success_StillReturns200WithTask()
    {
        var (client, task) = await NewTaskAsync("Assign ok");
        var techId = await TechnicianIdAsync("chidi");

        var response = await client.PutAsJsonAsync(
            $"/api/v1/tasks/{task.Id}/assign", new AssignTaskDto(techId, task.RowVersion), Json);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var updated = (await response.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
        Assert.Equal(techId, updated.TechnicianId);
        Assert.Equal(TaskStatusEnum.Assigned, updated.Status);
    }

    [Fact]
    public async Task Assign_UnknownTask_StillReturns404()
    {
        var client = factory.CreateClient();
        await AuthApiFactory.AuthenticateAsManagerAsync(client);

        var response = await client.PutAsJsonAsync("/api/v1/tasks/987654/assign", new AssignTaskDto(1, new byte[8]), Json);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Fact]
    public async Task Assign_UnknownTechnician_StillReturns400()
    {
        var (client, task) = await NewTaskAsync("Bad tech");

        var response = await client.PutAsJsonAsync(
            $"/api/v1/tasks/{task.Id}/assign", new AssignTaskDto(99999, task.RowVersion), Json);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }
}
