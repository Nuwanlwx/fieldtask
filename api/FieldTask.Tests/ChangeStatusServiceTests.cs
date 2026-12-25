using FieldTask.Api.Data;
using FieldTask.Api.Domain;
using FieldTask.Api.Domain.Entities;
using FieldTask.Api.Domain.Enums;
using FieldTask.Api.Services;
using FieldTask.Tests.TestSupport;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;

namespace FieldTask.Tests;

public class ChangeStatusServiceTests
{
    private static readonly DateTime Now = new(2026, 1, 1, 12, 0, 0, DateTimeKind.Utc);

    private static TaskService BuildService(FieldTaskDbContext db) =>
        new(db, new FakeClock(Now), NullLogger<TaskService>.Instance, new FakeEmbeddingService());

    private sealed record Seed(int BrunoTechId, int ChidiTechId, TaskActor Bruno, TaskActor Chidi, TaskActor Manager);

    private static async Task<Seed> SeedTechniciansAsync(SqlServerTestDatabase testDb)
    {
        using var db = testDb.CreateContext();
        var bruno = new Technician { Name = "Bruno Silva", Skill = "Electrical" };
        var chidi = new Technician { Name = "Chidi Okafor", Skill = "Plumbing" };
        db.Technicians.AddRange(bruno, chidi);
        await db.SaveChangesAsync();
        return new Seed(bruno.Id, chidi.Id,
            new TaskActor(2, false, bruno.Id), new TaskActor(3, false, chidi.Id), new TaskActor(1, true, null));
    }

    private static async Task<(int Id, byte[] RowVersion)> AddTaskAsync(
        SqlServerTestDatabase testDb, TaskStatusEnum status, int? technicianId)
    {
        using var db = testDb.CreateContext();
        var task = new ServiceTask { Title = "A task", Status = status, TechnicianId = technicianId };
        db.ServiceTasks.Add(task);
        await db.SaveChangesAsync();
        return (task.Id, task.RowVersion);
    }

    private static async Task<ServiceTask> ReloadAsync(SqlServerTestDatabase testDb, int id)
    {
        using var db = testDb.CreateContext();
        return await db.ServiceTasks.AsNoTracking().SingleAsync(t => t.Id == id);
    }

    // Each call uses a fresh context, like a fresh HTTP request.
    private static async Task<ChangeStatusResult> ChangeAsync(
        SqlServerTestDatabase testDb, int id, TaskStatusEnum status, byte[] rowVersion, TaskActor actor)
    {
        using var db = testDb.CreateContext();
        return await BuildService(db).ChangeStatusAsync(id, status, rowVersion, actor);
    }

    [Theory]
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Done)]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Assigned)]
    public async Task Technician_OwnTask_AssignedDoneToggle_Succeeds(TaskStatusEnum from, TaskStatusEnum to)
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, from, s.BrunoTechId);

        var result = await ChangeAsync(testDb, id, to, rv, s.Bruno);

        Assert.Equal(ChangeStatusOutcome.Success, result.Outcome);
        Assert.Equal(to, result.Task!.Status);
        Assert.False(rv.SequenceEqual(result.Task.RowVersion));
        Assert.Equal(to, (await ReloadAsync(testDb, id)).Status);
    }

    [Fact]
    public async Task Technician_SameStatusWithCurrentRowVersion_SucceedsAndBumpsRowVersion()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, TaskStatusEnum.Assigned, s.BrunoTechId);

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Assigned, rv, s.Bruno);

        Assert.Equal(ChangeStatusOutcome.Success, result.Outcome);
        Assert.False(rv.SequenceEqual(result.Task!.RowVersion)); // the no-op write still reached the DB
    }

    [Fact]
    public async Task SameStatusWithStaleRowVersion_ReturnsConflictWithCurrentTask_NotSilentSuccess()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, staleRv) = await AddTaskAsync(testDb, TaskStatusEnum.Assigned, s.BrunoTechId);
        await ChangeAsync(testDb, id, TaskStatusEnum.Done, staleRv, s.Manager); // someone else moves on

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Assigned, staleRv, s.Bruno);

        Assert.Equal(ChangeStatusOutcome.ConcurrencyConflict, result.Outcome);
        Assert.Equal(TaskStatusEnum.Done, result.Task!.Status); // the server's current task
        Assert.False(staleRv.SequenceEqual(result.Task.RowVersion));
        Assert.Equal(TaskStatusEnum.Done, (await ReloadAsync(testDb, id)).Status); // unchanged
    }

    [Fact]
    public async Task UnknownTask_ReturnsTaskNotFound()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);

        var result = await ChangeAsync(testDb, 999, TaskStatusEnum.Done, new byte[8], s.Bruno);

        Assert.Equal(ChangeStatusOutcome.TaskNotFound, result.Outcome);
        Assert.Null(result.Task);
    }

    [Fact]
    public async Task Technician_OtherTechniciansTask_ReturnsForbidden_AndTaskUnchanged()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, TaskStatusEnum.Assigned, s.BrunoTechId);

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Done, rv, s.Chidi);

        Assert.Equal(ChangeStatusOutcome.Forbidden, result.Outcome);
        Assert.Null(result.Task);
        Assert.Equal(TaskStatusEnum.Assigned, (await ReloadAsync(testDb, id)).Status);
    }

    [Fact]
    public async Task Technician_UnassignedTask_ReturnsForbidden()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, TaskStatusEnum.Open, null);

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Done, rv, s.Bruno);

        Assert.Equal(ChangeStatusOutcome.Forbidden, result.Outcome);
    }

    [Fact]
    public async Task User_WithoutTechnicianLink_NotManager_ReturnsForbidden()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, TaskStatusEnum.Assigned, s.BrunoTechId);

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Done, rv, new TaskActor(9, false, null));

        Assert.Equal(ChangeStatusOutcome.Forbidden, result.Outcome);
    }

    [Fact]
    public async Task CheckOrder_ForbiddenBeatsConflict()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, staleRv) = await AddTaskAsync(testDb, TaskStatusEnum.Assigned, s.BrunoTechId);
        await ChangeAsync(testDb, id, TaskStatusEnum.Done, staleRv, s.Bruno);

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Done, staleRv, s.Chidi);

        Assert.Equal(ChangeStatusOutcome.Forbidden, result.Outcome);
    }

    [Fact]
    public async Task CheckOrder_ConflictBeatsTransitionNotAllowed()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, staleRv) = await AddTaskAsync(testDb, TaskStatusEnum.Assigned, s.BrunoTechId);
        await ChangeAsync(testDb, id, TaskStatusEnum.Done, staleRv, s.Bruno);

        // Technician -> Open is not allowed, but the rowVersion is stale, so the conflict comes first.
        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Open, staleRv, s.Bruno);

        Assert.Equal(ChangeStatusOutcome.ConcurrencyConflict, result.Outcome);
    }

    [Fact]
    public async Task Technician_SettingOpen_ReturnsTransitionNotAllowed_WithoutTask()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, TaskStatusEnum.Assigned, s.BrunoTechId);

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Open, rv, s.Bruno);

        Assert.Equal(ChangeStatusOutcome.TransitionNotAllowed, result.Outcome);
        Assert.Null(result.Task); // the 422 body does not use a task (CR-N2)
        Assert.Equal(TaskStatusEnum.Assigned, (await ReloadAsync(testDb, id)).Status);
    }

    [Fact]
    public async Task Technician_OwnTaskCurrentlyOpen_ReturnsTransitionNotAllowed()
    {
        // A manager can set Open without unassigning; the technician then cannot move it themselves.
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, TaskStatusEnum.Open, s.BrunoTechId);

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Assigned, rv, s.Bruno);

        Assert.Equal(ChangeStatusOutcome.TransitionNotAllowed, result.Outcome);
    }

    [Theory]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Open)]     // reopen
    [InlineData(TaskStatusEnum.Open, TaskStatusEnum.Done)]
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Open)]
    public async Task Manager_AnyStatusOnTaskWithTechnician_Succeeds_AndKeepsTechnician(
        TaskStatusEnum from, TaskStatusEnum to)
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, from, s.BrunoTechId);

        var result = await ChangeAsync(testDb, id, to, rv, s.Manager);

        Assert.Equal(ChangeStatusOutcome.Success, result.Outcome);
        var reloaded = await ReloadAsync(testDb, id);
        Assert.Equal(to, reloaded.Status);
        Assert.Equal(s.BrunoTechId, reloaded.TechnicianId); // the status endpoint never changes the technician
    }

    [Fact]
    public async Task Manager_OpenToDoneOnUnassignedTask_Succeeds()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, TaskStatusEnum.Open, null);

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Done, rv, s.Manager);

        Assert.Equal(ChangeStatusOutcome.Success, result.Outcome);
    }

    [Fact]
    public async Task Manager_AssignedOnTaskWithoutTechnician_ReturnsTransitionNotAllowed()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedTechniciansAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, TaskStatusEnum.Open, null);

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Assigned, rv, s.Manager);

        Assert.Equal(ChangeStatusOutcome.TransitionNotAllowed, result.Outcome);
        Assert.Equal(TaskStatusEnum.Open, (await ReloadAsync(testDb, id)).Status);
    }

    [Fact]
    public void TransitionPolicy_Table()
    {
        Assert.True(TaskStatusTransitions.IsAllowed(false, TaskStatusEnum.Assigned, TaskStatusEnum.Done, 1));
        Assert.True(TaskStatusTransitions.IsAllowed(false, TaskStatusEnum.Done, TaskStatusEnum.Assigned, 1));
        Assert.False(TaskStatusTransitions.IsAllowed(false, TaskStatusEnum.Assigned, TaskStatusEnum.Open, 1));
        Assert.False(TaskStatusTransitions.IsAllowed(false, TaskStatusEnum.Open, TaskStatusEnum.Done, 1));
        Assert.True(TaskStatusTransitions.IsAllowed(true, TaskStatusEnum.Done, TaskStatusEnum.Open, null));
        Assert.False(TaskStatusTransitions.IsAllowed(true, TaskStatusEnum.Open, TaskStatusEnum.Assigned, null));
        Assert.True(TaskStatusTransitions.IsAllowed(true, TaskStatusEnum.Open, TaskStatusEnum.Assigned, 1));
    }
}
