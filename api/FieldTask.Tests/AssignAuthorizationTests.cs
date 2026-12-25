using System.Net;
using System.Net.Http.Json;
using FieldTask.Api.Data;
using FieldTask.Api.Domain.Entities;
using FieldTask.Api.Domain.Enums;
using FieldTask.Api.Dtos;
using FieldTask.Api.Services;
using FieldTask.Tests.TestSupport;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;

namespace FieldTask.Tests;

// Human decision (docs/requirements/offline-indexeddb.md, "who may assign tasks", option B): a Manager may assign
// anything; a Technician may only take a task that has no technician yet, and only for themselves. Otherwise the
// status endpoint's ownership check could be bypassed with two requests (security review B1).
public class AssignAuthorizationServiceTests
{
    private static readonly DateTime Now = new(2026, 1, 1, 12, 0, 0, DateTimeKind.Utc);

    private static TaskService BuildService(FieldTaskDbContext db) =>
        new(db, new FakeClock(Now), NullLogger<TaskService>.Instance, new FakeEmbeddingService());

    private sealed record Seed(int BrunoTechId, int ChidiTechId, TaskActor Bruno, TaskActor Manager);

    private static async Task<Seed> SeedAsync(SqlServerTestDatabase testDb)
    {
        using var db = testDb.CreateContext();
        var bruno = new Technician { Name = "Bruno Silva", Skill = "Electrical" };
        var chidi = new Technician { Name = "Chidi Okafor", Skill = "Plumbing" };
        db.Technicians.AddRange(bruno, chidi);
        await db.SaveChangesAsync();
        return new Seed(bruno.Id, chidi.Id, new TaskActor(2, false, bruno.Id), new TaskActor(1, true, null));
    }

    private static async Task<(int Id, byte[] RowVersion)> AddTaskAsync(SqlServerTestDatabase testDb, int? technicianId)
    {
        using var db = testDb.CreateContext();
        var task = new ServiceTask
        {
            Title = "A task",
            Status = technicianId is null ? TaskStatusEnum.Open : TaskStatusEnum.Assigned,
            TechnicianId = technicianId,
        };
        db.ServiceTasks.Add(task);
        await db.SaveChangesAsync();
        return (task.Id, task.RowVersion);
    }

    private static async Task<AssignTaskResult> AssignAsync(
        SqlServerTestDatabase testDb, int id, int technicianId, byte[] rowVersion, TaskActor actor)
    {
        using var db = testDb.CreateContext();
        return await BuildService(db).AssignTaskAsync(id, new AssignTaskDto(technicianId, rowVersion), actor);
    }

    private static async Task<int?> CurrentTechnicianAsync(SqlServerTestDatabase testDb, int id)
    {
        using var db = testDb.CreateContext();
        return (await db.ServiceTasks.AsNoTracking().SingleAsync(t => t.Id == id)).TechnicianId;
    }

    [Fact]
    public async Task Technician_UnassignedTaskToThemselves_Succeeds()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, null);

        var result = await AssignAsync(testDb, id, s.BrunoTechId, rv, s.Bruno);

        Assert.Equal(AssignOutcome.Success, result.Outcome);
        Assert.Equal(s.BrunoTechId, await CurrentTechnicianAsync(testDb, id));
    }

    [Fact]
    public async Task Technician_UnassignedTaskToSomeoneElse_IsForbidden()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, null);

        var result = await AssignAsync(testDb, id, s.ChidiTechId, rv, s.Bruno);

        Assert.Equal(AssignOutcome.Forbidden, result.Outcome);
        Assert.Null(await CurrentTechnicianAsync(testDb, id));
    }

    [Fact]
    public async Task Technician_TakingATaskAssignedToSomeoneElse_IsForbidden_AndTaskUnchanged()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, s.ChidiTechId);

        var result = await AssignAsync(testDb, id, s.BrunoTechId, rv, s.Bruno);

        Assert.Equal(AssignOutcome.Forbidden, result.Outcome);
        Assert.Equal(s.ChidiTechId, await CurrentTechnicianAsync(testDb, id));
    }

    [Fact]
    public async Task Technician_ReassigningTheirOwnTaskToThemselves_IsForbidden()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, s.BrunoTechId);

        var result = await AssignAsync(testDb, id, s.BrunoTechId, rv, s.Bruno);

        Assert.Equal(AssignOutcome.Forbidden, result.Outcome); // "has no technician yet" is the rule, not "is not someone else's"
    }

    [Fact]
    public async Task TechnicianUserWithoutLinkedTechnician_IsForbidden()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, null);

        var result = await AssignAsync(testDb, id, s.BrunoTechId, rv, new TaskActor(9, false, null));

        Assert.Equal(AssignOutcome.Forbidden, result.Outcome);
        Assert.Null(await CurrentTechnicianAsync(testDb, id));
    }

    [Fact]
    public async Task Manager_CanReassignAnyTaskToAnyTechnician()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, s.ChidiTechId);

        var result = await AssignAsync(testDb, id, s.BrunoTechId, rv, s.Manager);

        Assert.Equal(AssignOutcome.Success, result.Outcome);
        Assert.Equal(s.BrunoTechId, await CurrentTechnicianAsync(testDb, id));
    }

    [Fact]
    public async Task CheckOrder_NotFoundBeatsForbidden()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);

        var result = await AssignAsync(testDb, 424242, s.ChidiTechId, new byte[8], s.Bruno);

        Assert.Equal(AssignOutcome.TaskNotFound, result.Outcome);
    }

    [Fact]
    public async Task CheckOrder_ForbiddenBeatsTechnicianNotFound_AndStaleRowVersion()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, _) = await AddTaskAsync(testDb, s.ChidiTechId);

        var unknownTechnician = await AssignAsync(testDb, id, 99999, new byte[8], s.Bruno);
        var staleVersion = await AssignAsync(testDb, id, s.BrunoTechId, new byte[8], s.Bruno);

        Assert.Equal(AssignOutcome.Forbidden, unknownTechnician.Outcome);
        Assert.Equal(AssignOutcome.Forbidden, staleVersion.Outcome);
    }

    [Fact]
    public async Task Technician_AllowedAssign_StillChecksTechnicianExistsThenRowVersion()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, null);

        // Own technician id that no longer exists (stale claim): passes the 403 rule, fails the lookup.
        var ghost = await AssignAsync(testDb, id, 99999, rv, new TaskActor(2, false, 99999));
        var stale = await AssignAsync(testDb, id, s.BrunoTechId, new byte[8], s.Bruno);

        Assert.Equal(AssignOutcome.TechnicianNotFound, ghost.Outcome);
        Assert.Equal(AssignOutcome.ConcurrencyConflict, stale.Outcome);
    }
}

public class AssignAuthorizationEndpointTests(AuthApiFactory factory) : IClassFixture<AuthApiFactory>
{
    private async Task<(HttpClient Client, LoginResultDto Login)> ClientAsync(string user, string password)
    {
        var client = factory.CreateClient();
        return (client, await AuthApiFactory.AuthenticateAsync(client, user, password));
    }

    private async Task<TaskDetailDto> CreateUnassignedTaskAsync()
    {
        var (manager, _) = await ClientAsync("alice", "manager123");
        var created = await manager.PostAsJsonAsync("/api/v1/tasks", new CreateTaskDto("Assign test", 2), ApiTestJson.Options);
        return (await created.Content.ReadFromJsonAsync<TaskDetailDto>(ApiTestJson.Options))!;
    }

    private static Task<HttpResponseMessage> Assign(HttpClient client, TaskDetailDto task, int technicianId) =>
        client.PutAsJsonAsync($"/api/v1/tasks/{task.Id}/assign", new AssignTaskDto(technicianId, task.RowVersion), ApiTestJson.Options);

    [Fact]
    public async Task Assign_TechnicianTakesUnassignedTaskForThemselves_Returns200()
    {
        var (bruno, login) = await ClientAsync("bruno", "tech123");
        var task = await CreateUnassignedTaskAsync();

        var response = await Assign(bruno, task, login.TechnicianId!.Value);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var updated = (await response.Content.ReadFromJsonAsync<TaskDetailDto>(ApiTestJson.Options))!;
        Assert.Equal(login.TechnicianId, updated.TechnicianId);
    }

    [Fact]
    public async Task Assign_TechnicianTakesAnotherTechniciansTask_Returns403WithCorrelationId_AndTaskUnchanged()
    {
        // The bypass from security review B1: take a task, then change its status.
        var (bruno, brunoLogin) = await ClientAsync("bruno", "tech123");
        var (chidi, chidiLogin) = await ClientAsync("chidi", "tech123");
        var task = await CreateUnassignedTaskAsync();
        var chidiHasIt = await Assign(chidi, task, chidiLogin.TechnicianId!.Value);
        var current = (await chidiHasIt.Content.ReadFromJsonAsync<TaskDetailDto>(ApiTestJson.Options))!;

        var response = await Assign(bruno, current, brunoLogin.TechnicianId!.Value);

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        var problem = (await response.Content.ReadFromJsonAsync<ProblemDetails>())!;
        Assert.True(problem.Extensions.ContainsKey("correlationId"));
        var after = (await bruno.GetFromJsonAsync<TaskDetailDto>($"/api/v1/tasks/{task.Id}", ApiTestJson.Options))!;
        Assert.Equal(chidiLogin.TechnicianId, after.TechnicianId);
        Assert.Equal(current.RowVersion, after.RowVersion);
    }

    [Fact]
    public async Task Assign_TechnicianAssignsUnassignedTaskToSomeoneElse_Returns403()
    {
        var (bruno, _) = await ClientAsync("bruno", "tech123");
        var (_, chidiLogin) = await ClientAsync("chidi", "tech123");
        var task = await CreateUnassignedTaskAsync();

        var response = await Assign(bruno, task, chidiLogin.TechnicianId!.Value);

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }

    [Fact]
    public async Task Assign_ManagerReassignsAssignedTask_Returns200()
    {
        var (manager, _) = await ClientAsync("alice", "manager123");
        var (_, brunoLogin) = await ClientAsync("bruno", "tech123");
        var (_, chidiLogin) = await ClientAsync("chidi", "tech123");
        var task = await CreateUnassignedTaskAsync();
        var first = await Assign(manager, task, brunoLogin.TechnicianId!.Value);
        var current = (await first.Content.ReadFromJsonAsync<TaskDetailDto>(ApiTestJson.Options))!;

        var response = await Assign(manager, current, chidiLogin.TechnicianId!.Value);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Fact]
    public async Task Assign_UnknownTaskAsTechnician_Returns404NotForbidden()
    {
        var (bruno, login) = await ClientAsync("bruno", "tech123");

        var response = await bruno.PutAsJsonAsync("/api/v1/tasks/987654/assign",
            new AssignTaskDto(login.TechnicianId!.Value, new byte[8]), ApiTestJson.Options);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }
}
