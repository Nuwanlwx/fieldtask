using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using FieldTask.Api.Domain.Enums;
using FieldTask.Api.Dtos;
using FieldTask.Tests.TestSupport;
using Microsoft.AspNetCore.Mvc;
using Microsoft.IdentityModel.Tokens;

namespace FieldTask.Tests;

public class ChangeStatusEndpointTests(AuthApiFactory factory) : IClassFixture<AuthApiFactory>
{
    private static readonly JsonSerializerOptions Json = ApiTestJson.Options;

    private async Task<(HttpClient Client, LoginResultDto Login)> ClientAsync(string user, string password)
    {
        var client = factory.CreateClient();
        return (client, await AuthApiFactory.AuthenticateAsync(client, user, password));
    }

    // Manager creates a task and assigns it, so each test works on its own task.
    private async Task<TaskDetailDto> CreateAssignedTaskAsync(int technicianId)
    {
        var (manager, _) = await ClientAsync("alice", "manager123");
        var created = await manager.PostAsJsonAsync("/api/v1/tasks", new CreateTaskDto("Status test", 2), Json);
        var task = (await created.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
        var assigned = await manager.PutAsJsonAsync(
            $"/api/v1/tasks/{task.Id}/assign", new AssignTaskDto(technicianId, task.RowVersion), Json);
        return (await assigned.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
    }

    // The status endpoint is [Idempotent]: every call needs an Idempotency-Key (a fresh one per call here).
    private static Task<HttpResponseMessage> PutStatus(HttpClient client, int id, TaskStatusEnum status, byte[] rowVersion) =>
        PutRaw(client, id, JsonSerializer.Serialize(new ChangeTaskStatusDto(status, rowVersion), Json));

    private static Task<HttpResponseMessage> PutRaw(HttpClient client, int id, string json)
    {
        var request = new HttpRequestMessage(HttpMethod.Put, $"/api/v1/tasks/{id}/status")
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };
        request.Headers.Add("Idempotency-Key", Guid.NewGuid().ToString());
        return client.SendAsync(request);
    }

    [Fact]
    public async Task ChangeStatus_TechnicianOwnTask_Returns200WithNewRowVersion()
    {
        var (bruno, login) = await ClientAsync("bruno", "tech123");
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);

        var response = await PutStatus(bruno, task.Id, TaskStatusEnum.Done, task.RowVersion);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var updated = (await response.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
        Assert.Equal(TaskStatusEnum.Done, updated.Status);
        Assert.False(task.RowVersion.SequenceEqual(updated.RowVersion));
    }

    [Fact]
    public async Task ChangeStatus_ManagerReopensToOpen_Returns200()
    {
        var (manager, _) = await ClientAsync("alice", "manager123");
        var (_, login) = await ClientAsync("bruno", "tech123");
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);

        var response = await PutStatus(manager, task.Id, TaskStatusEnum.Open, task.RowVersion);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Fact]
    public async Task ChangeStatus_StaleRowVersion_Returns409WithCorrelationIdAndCurrent()
    {
        var (bruno, login) = await ClientAsync("bruno", "tech123");
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var first = await PutStatus(bruno, task.Id, TaskStatusEnum.Done, task.RowVersion);
        var after = (await first.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;

        var response = await PutStatus(bruno, task.Id, TaskStatusEnum.Assigned, task.RowVersion); // stale

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.Equal(409, body.RootElement.GetProperty("status").GetInt32());
        Assert.True(body.RootElement.TryGetProperty("correlationId", out _));
        var current = body.RootElement.GetProperty("current");
        Assert.Equal(task.Id, current.GetProperty("id").GetInt32());
        Assert.Equal("Done", current.GetProperty("status").GetString());
        Assert.Equal(Convert.ToBase64String(after.RowVersion), current.GetProperty("rowVersion").GetString());
    }

    [Fact]
    public async Task ChangeStatus_UnknownTask_Returns404ProblemDetails()
    {
        var (bruno, _) = await ClientAsync("bruno", "tech123");

        var response = await PutStatus(bruno, 987654, TaskStatusEnum.Done, new byte[8]);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        var problem = (await response.Content.ReadFromJsonAsync<ProblemDetails>())!;
        Assert.Equal("Task not found", problem.Title);
        Assert.True(problem.Extensions.ContainsKey("correlationId"));
    }

    [Theory]
    [InlineData("{\"status\":\"Done\"}")]                                    // rowVersion missing
    [InlineData("{\"status\":\"Done\",\"rowVersion\":\"AQID\"}")]            // 3 bytes, not 8
    [InlineData("{\"status\":\"Done\",\"rowVersion\":\"not base64!!\"}")]    // malformed
    [InlineData("{\"status\":\"Foo\",\"rowVersion\":\"AAAAAAAAB9E=\"}")]     // undefined name
    [InlineData("{\"status\":99,\"rowVersion\":\"AAAAAAAAB9E=\"}")]          // undefined number
    [InlineData("{\"rowVersion\":\"AAAAAAAAB9E=\"}")]                        // status missing
    public async Task ChangeStatus_InvalidBody_Returns400(string json)
    {
        var (bruno, login) = await ClientAsync("bruno", "tech123");
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);

        var response = await PutRaw(bruno, task.Id, json);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task ChangeStatus_NoToken_Returns401()
    {
        var response = await PutStatus(factory.CreateClient(), 1, TaskStatusEnum.Done, new byte[8]);

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task ChangeStatus_TechnicianNotOwner_Returns403()
    {
        var (_, brunoLogin) = await ClientAsync("bruno", "tech123");
        var (chidi, _) = await ClientAsync("chidi", "tech123");
        var task = await CreateAssignedTaskAsync(brunoLogin.TechnicianId!.Value);

        var response = await PutStatus(chidi, task.Id, TaskStatusEnum.Done, task.RowVersion);

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        var problem = (await response.Content.ReadFromJsonAsync<ProblemDetails>())!;
        Assert.True(problem.Extensions.ContainsKey("correlationId"));
    }

    [Fact]
    public async Task ChangeStatus_TechnicianSettingOpen_Returns422()
    {
        var (bruno, login) = await ClientAsync("bruno", "tech123");
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);

        var response = await PutStatus(bruno, task.Id, TaskStatusEnum.Open, task.RowVersion);

        Assert.Equal(HttpStatusCode.UnprocessableEntity, response.StatusCode);
        var problem = (await response.Content.ReadFromJsonAsync<ProblemDetails>())!;
        Assert.True(problem.Extensions.ContainsKey("correlationId"));
    }

    [Fact]
    public async Task ChangeStatus_ManagerAssignedOnTaskWithoutTechnician_Returns422()
    {
        var (manager, _) = await ClientAsync("alice", "manager123");
        var created = await manager.PostAsJsonAsync("/api/v1/tasks", new CreateTaskDto("No tech", 1), Json);
        var task = (await created.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;

        var response = await PutStatus(manager, task.Id, TaskStatusEnum.Assigned, task.RowVersion);

        Assert.Equal(HttpStatusCode.UnprocessableEntity, response.StatusCode);
    }

    [Fact]
    public async Task ChangeStatus_TokenWithoutUserId_Returns401()
    {
        var client = LegacyTokenClient();

        var response = await PutStatus(client, 1, TaskStatusEnum.Done, new byte[8]);

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task AssignTask_TokenWithoutUserId_Returns401ProblemDetails()
    {
        var client = LegacyTokenClient();

        var response = await client.PutAsJsonAsync("/api/v1/tasks/1/assign", new AssignTaskDto(1, new byte[8]), Json);

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        var problem = await response.Content.ReadFromJsonAsync<JsonElement>(Json);
        Assert.True(problem.TryGetProperty("correlationId", out _));
    }

    // A pre-upgrade style token (no sub / technicianId), validly signed.
    private HttpClient LegacyTokenClient()
    {
        var client = factory.CreateClient();
        var claims = new[]
        {
            new Claim(ClaimTypes.Name, "bruno"),
            new Claim(ClaimTypes.Role, "Technician"),
        };
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(AuthApiFactory.TestSigningKey));
        var jwt = new JwtSecurityToken("FieldTask.Api", "FieldTask.Web", claims,
            expires: DateTime.UtcNow.AddHours(1),
            signingCredentials: new SigningCredentials(key, SecurityAlgorithms.HmacSha256));
        client.DefaultRequestHeaders.Authorization =
            new AuthenticationHeaderValue("Bearer", new JwtSecurityTokenHandler().WriteToken(jwt));
        return client;
    }
}
