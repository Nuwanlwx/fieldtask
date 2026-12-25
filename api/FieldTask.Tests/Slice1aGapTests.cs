using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using FieldTask.Api.Data;
using FieldTask.Api.Domain.Entities;
using FieldTask.Api.Domain.Enums;
using FieldTask.Api.Dtos;
using FieldTask.Api.Services;
using FieldTask.Tests.TestSupport;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.IdentityModel.Tokens;

namespace FieldTask.Tests;

// QA gap tests for slice 1a (docs/test-reports/offline-indexeddb-1a.md). They add assertions the
// developer-written suites did not make: full check-order pairs, reassignment, exhaustive transition
// tables with "task unchanged", list filter combinations, 409 `current` shape, replay side effects,
// invalid-JWT variants and endpoint-level concurrency.

public class ChangeStatusGapServiceTests
{
    private static readonly DateTime Now = new(2026, 1, 1, 12, 0, 0, DateTimeKind.Utc);

    private static TaskService BuildService(FieldTaskDbContext db) =>
        new(db, new FakeClock(Now), NullLogger<TaskService>.Instance, new FakeEmbeddingService());

    private sealed record Seed(int BrunoTechId, int ChidiTechId, TaskActor Bruno, TaskActor Chidi, TaskActor Manager);

    private static async Task<Seed> SeedAsync(SqlServerTestDatabase testDb)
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
        SqlServerTestDatabase testDb, TaskStatusEnum status, int? technicianId, string title = "A task")
    {
        using var db = testDb.CreateContext();
        var task = new ServiceTask { Title = title, Status = status, TechnicianId = technicianId };
        db.ServiceTasks.Add(task);
        await db.SaveChangesAsync();
        return (task.Id, task.RowVersion);
    }

    private static async Task<ServiceTask> ReloadAsync(SqlServerTestDatabase testDb, int id)
    {
        using var db = testDb.CreateContext();
        return await db.ServiceTasks.AsNoTracking().SingleAsync(t => t.Id == id);
    }

    private static async Task<ChangeStatusResult> ChangeAsync(
        SqlServerTestDatabase testDb, int id, TaskStatusEnum status, byte[] rowVersion, TaskActor actor)
    {
        using var db = testDb.CreateContext();
        return await BuildService(db).ChangeStatusAsync(id, status, rowVersion, actor);
    }

    // ---- US-4 check order, every adjacent/non-adjacent pair: 404 -> 403 -> 409 -> 422 ----

    [Fact]
    public async Task CheckOrder_NotFoundBeatsForbidden_UnlinkedTechnicianOnUnknownTask()
    {
        using var testDb = new SqlServerTestDatabase();
        await SeedAsync(testDb);

        var result = await ChangeAsync(testDb, 424242, TaskStatusEnum.Done, new byte[8], new TaskActor(9, false, null));

        Assert.Equal(ChangeStatusOutcome.TaskNotFound, result.Outcome);
    }

    [Fact]
    public async Task CheckOrder_NotFoundBeatsConflict_StaleVersionOnUnknownTask()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);

        var result = await ChangeAsync(testDb, 424242, TaskStatusEnum.Open, new byte[8], s.Manager);

        Assert.Equal(ChangeStatusOutcome.TaskNotFound, result.Outcome);
    }

    [Fact]
    public async Task CheckOrder_ForbiddenBeatsTransitionNotAllowed_AndTaskUnchanged()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, TaskStatusEnum.Assigned, s.BrunoTechId);

        // Chidi does not own it AND Open is not allowed for technicians; ownership wins, with a CURRENT rowVersion.
        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Open, rv, s.Chidi);

        Assert.Equal(ChangeStatusOutcome.Forbidden, result.Outcome);
        var reloaded = await ReloadAsync(testDb, id);
        Assert.Equal(TaskStatusEnum.Assigned, reloaded.Status);
        Assert.Equal(rv, reloaded.RowVersion);
    }

    [Fact]
    public async Task CheckOrder_ForbiddenBeatsConflictAndTransition_AllThreeViolated()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, staleRv) = await AddTaskAsync(testDb, TaskStatusEnum.Assigned, s.BrunoTechId);
        await ChangeAsync(testDb, id, TaskStatusEnum.Done, staleRv, s.Manager);

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Open, staleRv, s.Chidi);

        Assert.Equal(ChangeStatusOutcome.Forbidden, result.Outcome);
    }

    // ---- Reassignment while the device was offline (design 2.4 step 2) ----

    [Fact]
    public async Task Technician_TaskReassignedToSomeoneElse_OldOwnerGetsForbidden_NewOwnerGetsConflictWithCurrent()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rvSeenByBruno) = await AddTaskAsync(testDb, TaskStatusEnum.Assigned, s.BrunoTechId);

        // Manager reassigns to chidi while bruno's device is offline.
        AssignTaskResult assigned;
        using (var db = testDb.CreateContext())
            assigned = await BuildService(db).AssignTaskAsync(id, new AssignTaskDto(s.ChidiTechId, rvSeenByBruno), s.Manager);
        Assert.Equal(AssignOutcome.Success, assigned.Outcome);

        var brunoResult = await ChangeAsync(testDb, id, TaskStatusEnum.Done, rvSeenByBruno, s.Bruno);
        var chidiWithStale = await ChangeAsync(testDb, id, TaskStatusEnum.Done, rvSeenByBruno, s.Chidi);

        // Bruno: a failed op (403), NOT a conflict he could "keep mine" forever.
        Assert.Equal(ChangeStatusOutcome.Forbidden, brunoResult.Outcome);
        Assert.Null(brunoResult.Task);
        // Chidi: owns it but his version is stale.
        Assert.Equal(ChangeStatusOutcome.ConcurrencyConflict, chidiWithStale.Outcome);
        Assert.Equal(s.ChidiTechId, chidiWithStale.Task!.TechnicianId);
        Assert.Equal(assigned.Task!.RowVersion, chidiWithStale.Task.RowVersion);
        Assert.Equal(TaskStatusEnum.Assigned, (await ReloadAsync(testDb, id)).Status); // nobody changed it
    }

    // ---- Transition tables, exhaustive, with "task unchanged" on rejection ----

    [Theory]
    [InlineData(TaskStatusEnum.Open, TaskStatusEnum.Open, false)]
    [InlineData(TaskStatusEnum.Open, TaskStatusEnum.Assigned, false)]
    [InlineData(TaskStatusEnum.Open, TaskStatusEnum.Done, false)]
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Open, false)]
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Assigned, true)]
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Done, true)]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Open, false)]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Assigned, true)]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Done, true)]
    public async Task Technician_OwnTask_AllNineTransitions(TaskStatusEnum from, TaskStatusEnum to, bool allowed)
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, from, s.BrunoTechId);

        var result = await ChangeAsync(testDb, id, to, rv, s.Bruno);

        var reloaded = await ReloadAsync(testDb, id);
        if (allowed)
        {
            Assert.Equal(ChangeStatusOutcome.Success, result.Outcome);
            Assert.Equal(to, reloaded.Status);
            Assert.False(rv.SequenceEqual(reloaded.RowVersion));
        }
        else
        {
            Assert.Equal(ChangeStatusOutcome.TransitionNotAllowed, result.Outcome);
            Assert.Equal(from, reloaded.Status);
            Assert.Equal(rv, reloaded.RowVersion); // no write happened
        }
    }

    [Theory]
    [InlineData(TaskStatusEnum.Open, TaskStatusEnum.Open)]
    [InlineData(TaskStatusEnum.Open, TaskStatusEnum.Assigned)]
    [InlineData(TaskStatusEnum.Open, TaskStatusEnum.Done)]
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Open)]
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Assigned)]
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Done)]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Open)]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Assigned)]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Done)]
    public async Task Manager_TaskWithTechnician_AllNineTransitionsSucceed(TaskStatusEnum from, TaskStatusEnum to)
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, from, s.BrunoTechId);

        var result = await ChangeAsync(testDb, id, to, rv, s.Manager);

        Assert.Equal(ChangeStatusOutcome.Success, result.Outcome);
        var reloaded = await ReloadAsync(testDb, id);
        Assert.Equal(to, reloaded.Status);
        Assert.Equal(s.BrunoTechId, reloaded.TechnicianId);
    }

    [Theory]
    [InlineData(TaskStatusEnum.Open, TaskStatusEnum.Open, true)]
    [InlineData(TaskStatusEnum.Open, TaskStatusEnum.Assigned, false)]
    [InlineData(TaskStatusEnum.Open, TaskStatusEnum.Done, true)]
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Open, true)]
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Assigned, false)] // Gate 1 #5 also blocks the same-status no-op
    [InlineData(TaskStatusEnum.Assigned, TaskStatusEnum.Done, true)]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Open, true)]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Assigned, false)]
    [InlineData(TaskStatusEnum.Done, TaskStatusEnum.Done, true)]
    public async Task Manager_TaskWithoutTechnician_AssignedIsRejected_Others(TaskStatusEnum from, TaskStatusEnum to, bool allowed)
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var (id, rv) = await AddTaskAsync(testDb, from, null);

        var result = await ChangeAsync(testDb, id, to, rv, s.Manager);

        var reloaded = await ReloadAsync(testDb, id);
        Assert.Equal(allowed ? ChangeStatusOutcome.Success : ChangeStatusOutcome.TransitionNotAllowed, result.Outcome);
        Assert.Null(reloaded.TechnicianId);
        Assert.Equal(allowed ? to : from, reloaded.Status);
    }

    // ---- Success keeps everything else intact ----

    [Fact]
    public async Task Success_ReturnsFullDetail_AndLeavesTitleNotesTechnicianUntouched()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        int id;
        byte[] rv;
        using (var db = testDb.CreateContext())
        {
            var task = new ServiceTask
            {
                Title = "Keep me", Priority = 3, Status = TaskStatusEnum.Assigned, TechnicianId = s.BrunoTechId,
                Notes = { new TaskNote { Text = "n1" }, new TaskNote { Text = "n2" } },
            };
            db.ServiceTasks.Add(task);
            await db.SaveChangesAsync();
            (id, rv) = (task.Id, task.RowVersion);
        }

        var result = await ChangeAsync(testDb, id, TaskStatusEnum.Done, rv, s.Bruno);

        Assert.Equal(ChangeStatusOutcome.Success, result.Outcome);
        Assert.Equal("Keep me", result.Task!.Title);
        Assert.Equal(3, result.Task.Priority);
        Assert.Equal("Bruno Silva", result.Task.TechnicianName);
        Assert.Equal(2, result.Task.Notes.Count);
        using var verify = testDb.CreateContext();
        var stored = await verify.ServiceTasks.Include(t => t.Notes).AsNoTracking().SingleAsync(t => t.Id == id);
        Assert.Equal(2, stored.Notes.Count);
        Assert.Equal(result.Task.RowVersion, stored.RowVersion); // the DTO carries the post-write version
    }

    // ---- List: technicianId combined with status / search / paging ----

    [Fact]
    public async Task GetTasks_TechnicianIdWithStatusSearchAndPaging_ReturnsExactSliceWithoutOverlap()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        var t0 = new DateTime(2026, 3, 1, 8, 0, 0, DateTimeKind.Utc);
        using (var seed = testDb.CreateContext())
        {
            for (var i = 0; i < 5; i++)
                seed.ServiceTasks.Add(new ServiceTask { Title = $"Pump {i}", Status = TaskStatusEnum.Assigned, TechnicianId = s.BrunoTechId, CreatedAt = t0.AddMinutes(i) });
            seed.ServiceTasks.AddRange(
                new ServiceTask { Title = "Pump done", Status = TaskStatusEnum.Done, TechnicianId = s.BrunoTechId, CreatedAt = t0 },
                new ServiceTask { Title = "Fan", Status = TaskStatusEnum.Assigned, TechnicianId = s.BrunoTechId, CreatedAt = t0 },
                new ServiceTask { Title = "Pump chidi", Status = TaskStatusEnum.Assigned, TechnicianId = s.ChidiTechId, CreatedAt = t0 },
                new ServiceTask { Title = "Pump open", Status = TaskStatusEnum.Open, CreatedAt = t0 });
            await seed.SaveChangesAsync();
        }

        using var db = testDb.CreateContext();
        var service = BuildService(db);
        var page1 = await service.GetTasksAsync(1, 2, TaskStatusEnum.Assigned, "Pump", s.BrunoTechId);
        var page2 = await service.GetTasksAsync(2, 2, TaskStatusEnum.Assigned, "Pump", s.BrunoTechId);
        var page3 = await service.GetTasksAsync(3, 2, TaskStatusEnum.Assigned, "Pump", s.BrunoTechId);
        var page4 = await service.GetTasksAsync(4, 2, TaskStatusEnum.Assigned, "Pump", s.BrunoTechId);

        Assert.All(new[] { page1, page2, page3, page4 }, p => Assert.Equal(5, p.Total));
        Assert.Equal([2, 2, 1, 0], new[] { page1, page2, page3, page4 }.Select(p => p.Items.Count));
        var all = page1.Items.Concat(page2.Items).Concat(page3.Items).ToList();
        Assert.Equal(5, all.Select(i => i.Id).Distinct().Count());
        Assert.All(all, i =>
        {
            Assert.Equal(s.BrunoTechId, i.TechnicianId);
            Assert.Equal(TaskStatusEnum.Assigned, i.Status);
            Assert.StartsWith("Pump ", i.Title);
            Assert.Equal(8, i.RowVersion.Length);
        });
        Assert.Equal(["Pump 4", "Pump 3", "Pump 2", "Pump 1", "Pump 0"], all.Select(i => i.Title)); // newest first
    }

    [Fact]
    public async Task GetTasks_UnknownTechnicianId_ReturnsEmptyPage_NotUnfilteredList()
    {
        using var testDb = new SqlServerTestDatabase();
        await SeedAsync(testDb);
        await AddTaskAsync(testDb, TaskStatusEnum.Open, null);

        using var db = testDb.CreateContext();
        var result = await BuildService(db).GetTasksAsync(1, 10, null, null, technicianId: 98765);

        Assert.Equal(0, result.Total);
        Assert.Empty(result.Items);
    }

    [Fact]
    public async Task GetTasks_PageSize100_ReturnsUpTo100_AndAbove100FallsBackToDefault()
    {
        using var testDb = new SqlServerTestDatabase();
        var s = await SeedAsync(testDb);
        using (var seed = testDb.CreateContext())
        {
            for (var i = 0; i < 120; i++)
                seed.ServiceTasks.Add(new ServiceTask { Title = $"T{i}", TechnicianId = s.BrunoTechId });
            await seed.SaveChangesAsync();
        }

        using var db = testDb.CreateContext();
        var service = BuildService(db);
        var p100 = await service.GetTasksAsync(1, 100, null, null, s.BrunoTechId);
        var p2 = await service.GetTasksAsync(2, 100, null, null, s.BrunoTechId);
        var p101 = await service.GetTasksAsync(1, 101, null, null, s.BrunoTechId);

        Assert.Equal(100, p100.Items.Count);
        Assert.Equal(120, p100.Total);
        Assert.Equal(20, p2.Items.Count);
        Assert.Equal(10, p101.PageSize); // existing behaviour the client must avoid (design 2.3)
        Assert.Empty(p100.Items.Select(i => i.Id).Intersect(p2.Items.Select(i => i.Id)));
    }
}

public class Slice1aGapEndpointTests(AuthApiFactory factory) : IClassFixture<AuthApiFactory>
{
    private static readonly JsonSerializerOptions Json = ApiTestJson.Options;

    private async Task<(HttpClient Client, LoginResultDto Login)> ClientAsync(string user, string password)
    {
        var client = factory.CreateClient();
        return (client, await AuthApiFactory.AuthenticateAsync(client, user, password));
    }

    private Task<(HttpClient Client, LoginResultDto Login)> BrunoAsync() => ClientAsync("bruno", "tech123");
    private Task<(HttpClient Client, LoginResultDto Login)> ChidiAsync() => ClientAsync("chidi", "tech123");
    private Task<(HttpClient Client, LoginResultDto Login)> ManagerAsync() => ClientAsync("alice", "manager123");

    private async Task<TaskDetailDto> CreateAssignedTaskAsync(int technicianId, string title = "Gap test")
    {
        var (manager, _) = await ManagerAsync();
        var created = await manager.PostAsJsonAsync("/api/v1/tasks", new CreateTaskDto(title, 2), Json);
        var task = (await created.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
        var assigned = await manager.PutAsJsonAsync(
            $"/api/v1/tasks/{task.Id}/assign", new AssignTaskDto(technicianId, task.RowVersion), Json);
        return (await assigned.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
    }

    private static HttpRequestMessage StatusRequest(int id, string json, string? key)
    {
        var request = new HttpRequestMessage(HttpMethod.Put, $"/api/v1/tasks/{id}/status")
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };
        if (key is not null)
            request.Headers.Add("Idempotency-Key", key);
        return request;
    }

    private static string Body(TaskStatusEnum status, byte[] rowVersion) =>
        JsonSerializer.Serialize(new ChangeTaskStatusDto(status, rowVersion), Json);

    private static Task<HttpResponseMessage> Put(HttpClient c, int id, TaskStatusEnum status, byte[] rv, string? key = null) =>
        c.SendAsync(StatusRequest(id, Body(status, rv), key ?? Guid.NewGuid().ToString()));

    private static async Task<TaskDetailDto> GetAsync(HttpClient c, int id) =>
        (await c.GetFromJsonAsync<TaskDetailDto>($"/api/v1/tasks/{id}", Json))!;

    // ---- US-4.4: 400 is a ProblemDetails and nothing changed ----

    [Theory]
    [InlineData("")]                                                         // empty body
    [InlineData("null")]
    [InlineData("{\"status\":\"Done\"}")]                                    // rowVersion missing
    [InlineData("{\"status\":\"Done\",\"rowVersion\":null}")]
    [InlineData("{\"status\":\"Done\",\"rowVersion\":\"\"}")]                // empty -> 0 bytes
    [InlineData("{\"status\":\"Done\",\"rowVersion\":\"AAAAAAAAB9EAAA==\"}")] // 10 bytes
    [InlineData("{\"status\":\"Foo\",\"rowVersion\":\"AAAAAAAAB9E=\"}")]
    [InlineData("{\"status\":0,\"rowVersion\":\"AAAAAAAAB9E=\"}")]           // 0 is not a defined status
    [InlineData("{\"status\":99,\"rowVersion\":\"AAAAAAAAB9E=\"}")]
    [InlineData("{\"status\":null,\"rowVersion\":\"AAAAAAAAB9E=\"}")]
    public async Task ChangeStatus_InvalidBody_Returns400ProblemDetailsWithCorrelationId_AndTaskUnchanged(string json)
    {
        var (bruno, login) = await BrunoAsync();
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);

        var response = await bruno.SendAsync(StatusRequest(task.Id, json, Guid.NewGuid().ToString()));

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType!.MediaType);
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.True(body.RootElement.TryGetProperty("correlationId", out _));
        var after = await GetAsync(bruno, task.Id);
        Assert.Equal(task.RowVersion, after.RowVersion);
        Assert.Equal(TaskStatusEnum.Assigned, after.Status);
    }

    [Fact]
    public async Task ChangeStatus_NumericStatusThatIsDefined_IsAccepted()
    {
        // JsonStringEnumConverter also takes integers: 3 = Done. Pins that [EnumDataType] only rejects UNDEFINED numbers.
        var (bruno, login) = await BrunoAsync();
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var json = $"{{\"status\":3,\"rowVersion\":\"{Convert.ToBase64String(task.RowVersion)}\"}}";

        var response = await bruno.SendAsync(StatusRequest(task.Id, json, Guid.NewGuid().ToString()));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(TaskStatusEnum.Done, (await GetAsync(bruno, task.Id)).Status);
    }

    // ---- US-5.1: header shapes ----

    [Fact]
    public async Task Status_TwoIdempotencyKeyHeaders_Returns400_AndTaskUnchanged()
    {
        var (bruno, login) = await BrunoAsync();
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var request = StatusRequest(task.Id, Body(TaskStatusEnum.Done, task.RowVersion), null);
        request.Headers.Add("Idempotency-Key", ["key-one", "key-two"]);

        var response = await bruno.SendAsync(request);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal(task.RowVersion, (await GetAsync(bruno, task.Id)).RowVersion);
    }

    // ---- US-4.5: invalid JWT variants ----

    private static string MintToken(string signingKey, DateTime notBefore, DateTime expires)
    {
        var claims = new[]
        {
            new Claim(JwtRegisteredClaimNames.Sub, "2"), new Claim(ClaimTypes.Name, "bruno"),
            new Claim(ClaimTypes.Role, "Technician"), new Claim("technicianId", "1"),
        };
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(signingKey));
        var jwt = new JwtSecurityToken("FieldTask.Api", "FieldTask.Web", claims, notBefore, expires,
            new SigningCredentials(key, SecurityAlgorithms.HmacSha256));
        return new JwtSecurityTokenHandler().WriteToken(jwt);
    }

    [Fact]
    public async Task ChangeStatus_InvalidTokens_Return401_AndCreateNoIdempotencyRecord()
    {
        var now = DateTime.UtcNow;
        var tokens = new Dictionary<string, string>
        {
            ["garbage"] = "not.a.jwt",
            ["wrong key"] = MintToken("another-signing-key-another-signing-key-32+", now.AddMinutes(-1), now.AddHours(1)),
            ["expired"] = MintToken(AuthApiFactory.TestSigningKey, now.AddHours(-3), now.AddHours(-2)),
        };

        foreach (var (name, token) in tokens)
        {
            var client = factory.CreateClient();
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
            var key = $"invalid-token-{name.Replace(' ', '-')}";

            var response = await client.SendAsync(StatusRequest(1, Body(TaskStatusEnum.Done, new byte[8]), key));

            Assert.True(HttpStatusCode.Unauthorized == response.StatusCode, $"{name}: expected 401, got {(int)response.StatusCode}");
            using var scope = factory.Services.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<FieldTaskDbContext>();
            Assert.False(await db.IdempotencyRecords.AnyAsync(r => r.Key == key), name);
        }
    }

    // ---- US-4.5 / design 2.4 step 2: reassignment at the HTTP level ----

    [Fact]
    public async Task ChangeStatus_AfterReassignment_OldOwner403_NewOwner409WithCurrent_ThenNewOwnerSucceeds()
    {
        var (bruno, brunoLogin) = await BrunoAsync();
        var (chidi, chidiLogin) = await ChidiAsync();
        var (manager, _) = await ManagerAsync();
        var task = await CreateAssignedTaskAsync(brunoLogin.TechnicianId!.Value);
        var reassigned = await manager.PutAsJsonAsync(
            $"/api/v1/tasks/{task.Id}/assign", new AssignTaskDto(chidiLogin.TechnicianId!.Value, task.RowVersion), Json);
        var afterReassign = (await reassigned.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;

        var oldOwner = await Put(bruno, task.Id, TaskStatusEnum.Done, task.RowVersion);
        var newOwnerStale = await Put(chidi, task.Id, TaskStatusEnum.Done, task.RowVersion);

        Assert.Equal(HttpStatusCode.Forbidden, oldOwner.StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, newOwnerStale.StatusCode);
        using (var body = JsonDocument.Parse(await newOwnerStale.Content.ReadAsStringAsync()))
        {
            var current = body.RootElement.GetProperty("current");
            Assert.Equal(chidiLogin.TechnicianId, current.GetProperty("technicianId").GetInt32());
            Assert.Equal(Convert.ToBase64String(afterReassign.RowVersion), current.GetProperty("rowVersion").GetString());
        }
        Assert.Equal(afterReassign.RowVersion, (await GetAsync(manager, task.Id)).RowVersion); // untouched by both

        var fresh = await Put(chidi, task.Id, TaskStatusEnum.Done, afterReassign.RowVersion);
        Assert.Equal(HttpStatusCode.OK, fresh.StatusCode);
    }

    // ---- US-4.2: 409 `current` is the same task GET returns ----

    [Fact]
    public async Task ChangeStatus_Conflict409_CurrentEqualsGetByIdIncludingNotesAndTechnicianName()
    {
        var (bruno, login) = await BrunoAsync();
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value, "Shape check");
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<FieldTaskDbContext>();
            db.Set<TaskNote>().Add(new TaskNote { ServiceTaskId = task.Id, Text = "first note", CreatedAt = DateTime.UtcNow });
            await db.SaveChangesAsync();
        }
        var firstOk = await Put(bruno, task.Id, TaskStatusEnum.Done, task.RowVersion);
        Assert.Equal(HttpStatusCode.OK, firstOk.StatusCode);

        var conflict = await Put(bruno, task.Id, TaskStatusEnum.Assigned, task.RowVersion); // stale

        Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
        Assert.Equal("application/problem+json", conflict.Content.Headers.ContentType!.MediaType);
        using var body = JsonDocument.Parse(await conflict.Content.ReadAsStringAsync());
        Assert.Equal("Concurrency conflict", body.RootElement.GetProperty("title").GetString());
        Assert.True(body.RootElement.TryGetProperty("correlationId", out _));
        var current = body.RootElement.GetProperty("current").Deserialize<TaskDetailDto>(Json)!;
        var viaGet = await GetAsync(bruno, task.Id);
        Assert.Equal(viaGet.Id, current.Id);
        Assert.Equal(viaGet.Title, current.Title);
        Assert.Equal(viaGet.Status, current.Status);
        Assert.Equal(viaGet.Priority, current.Priority);
        Assert.Equal(viaGet.TechnicianId, current.TechnicianId);
        Assert.Equal("Bruno Silva", current.TechnicianName);
        Assert.Equal(viaGet.RowVersion, current.RowVersion);
        Assert.Single(current.Notes);
        Assert.Equal("first note", current.Notes[0].Text);
        Assert.Equal(TaskStatusEnum.Done, viaGet.Status); // the stale request changed nothing
    }

    // ---- US-4.7 at HTTP level ----

    [Fact]
    public async Task ChangeStatus_SameStatusStale_Returns409_SameStatusCurrent_Returns200AndBumpsRowVersion()
    {
        var (bruno, login) = await BrunoAsync();
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);

        var current = await Put(bruno, task.Id, TaskStatusEnum.Assigned, task.RowVersion); // no-op, current version
        Assert.Equal(HttpStatusCode.OK, current.StatusCode);
        var bumped = (await current.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
        Assert.False(task.RowVersion.SequenceEqual(bumped.RowVersion));

        var stale = await Put(bruno, task.Id, TaskStatusEnum.Assigned, task.RowVersion); // no-op, stale version
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        Assert.Equal(bumped.RowVersion, (await GetAsync(bruno, task.Id)).RowVersion);
    }

    [Fact]
    public async Task ChangeStatus_ManagerWalksThroughEveryStatus_EachReturns200WithNewRowVersion()
    {
        var (_, login) = await BrunoAsync();
        var (manager, _) = await ManagerAsync();
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var rv = task.RowVersion;

        foreach (var target in new[] { TaskStatusEnum.Done, TaskStatusEnum.Open, TaskStatusEnum.Assigned, TaskStatusEnum.Open })
        {
            var response = await Put(manager, task.Id, target, rv);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var updated = (await response.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
            Assert.Equal(target, updated.Status);
            Assert.False(rv.SequenceEqual(updated.RowVersion));
            Assert.Equal(task.TechnicianId, updated.TechnicianId);
            rv = updated.RowVersion;
        }
    }

    // ---- US-5 replay of stored 4xx: same body AND the task is not touched by the replay ----

    [Fact]
    public async Task Status_Transition422_ReplayHasIdenticalBody_AndTaskUnchanged()
    {
        var (bruno, login) = await BrunoAsync();
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var key = Guid.NewGuid().ToString();

        var first = await Put(bruno, task.Id, TaskStatusEnum.Open, task.RowVersion, key);
        var second = await Put(bruno, task.Id, TaskStatusEnum.Open, task.RowVersion, key);

        Assert.Equal(HttpStatusCode.UnprocessableEntity, second.StatusCode);
        Assert.Equal(await first.Content.ReadAsStringAsync(), await second.Content.ReadAsStringAsync());
        Assert.True(second.Headers.TryGetValues("Idempotency-Replayed", out var v) && v.Contains("true"));
        var after = await GetAsync(bruno, task.Id);
        Assert.Equal(task.RowVersion, after.RowVersion);
        Assert.Equal(TaskStatusEnum.Assigned, after.Status);
    }

    [Fact]
    public async Task Status_Conflict409_ReplayDoesNotModifyTask_AndStillCarriesFirstCurrent()
    {
        var (bruno, login) = await BrunoAsync();
        var task = await CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var moved = await Put(bruno, task.Id, TaskStatusEnum.Done, task.RowVersion);
        var movedTask = (await moved.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
        var key = Guid.NewGuid().ToString();

        var first = await Put(bruno, task.Id, TaskStatusEnum.Assigned, task.RowVersion, key);
        // Someone else changes the task again between the original 409 and the replay.
        var (manager, _) = await ManagerAsync();
        var later = await Put(manager, task.Id, TaskStatusEnum.Open, movedTask.RowVersion);
        var laterTask = (await later.Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
        var replay = await Put(bruno, task.Id, TaskStatusEnum.Assigned, task.RowVersion, key);

        Assert.Equal(HttpStatusCode.Conflict, replay.StatusCode);
        var replayBody = await replay.Content.ReadAsStringAsync();
        Assert.Equal(await first.Content.ReadAsStringAsync(), replayBody);
        Assert.Equal(laterTask.RowVersion, (await GetAsync(bruno, task.Id)).RowVersion); // replay wrote nothing
    }

    // ---- US-5.7 on the real status endpoint ----

    [Fact]
    public async Task Status_ManyConcurrentIdenticalRequests_TaskModifiedExactlyOnce()
    {
        using var host = new IdempotencyTestHost(factory);
        var (bruno, login) = await host.BrunoAsync();
        var task = await host.CreateAssignedTaskAsync(login.TechnicianId!.Value);
        var key = Guid.NewGuid().ToString();
        var body = Body(TaskStatusEnum.Done, task.RowVersion);

        var responses = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => bruno.SendAsync(StatusRequest(task.Id, body, key))));

        var codes = responses.Select(r => r.StatusCode).ToList();
        Assert.All(codes, c => Assert.True(c is HttpStatusCode.OK or HttpStatusCode.TooManyRequests, $"unexpected {c}"));
        var fresh = responses.Where(r => r.StatusCode == HttpStatusCode.OK
            && !(r.Headers.TryGetValues("Idempotency-Replayed", out var v) && v.Contains("true"))).ToList();
        Assert.Single(fresh);
        var executions = host.Sink.ForKey(key).Count(e => e.MessageTemplate.Text.StartsWith("Task {TaskId} status"));
        Assert.Equal(1, executions);
        var freshTask = (await fresh[0].Content.ReadFromJsonAsync<TaskDetailDto>(Json))!;
        var current = await bruno.GetFromJsonAsync<TaskDetailDto>($"/api/v1/tasks/{task.Id}", Json);
        Assert.Equal(freshTask.RowVersion, current!.RowVersion); // exactly one bump
        Assert.Equal(1, await host.WithDbAsync(db => db.IdempotencyRecords.CountAsync(r => r.Key == key)));
    }

    // ---- US-2 server side: list endpoint ----

    [Fact]
    public async Task GetTasks_TechnicianIdCombinedWithStatusSearchAndPaging_Endpoint()
    {
        var (bruno, login) = await BrunoAsync();
        var (manager, _) = await ManagerAsync();
        var marker = $"gapq{Guid.NewGuid():N}"[..14];
        var mine = new List<TaskDetailDto>();
        for (var i = 0; i < 3; i++)
            mine.Add(await CreateAssignedTaskAsync(login.TechnicianId!.Value, $"{marker} mine {i}"));
        var (_, chidiLogin) = await ChidiAsync();
        await CreateAssignedTaskAsync(chidiLogin.TechnicianId!.Value, $"{marker} theirs");
        await manager.PostAsJsonAsync("/api/v1/tasks", new CreateTaskDto($"{marker} unassigned", 1), Json); // Open, no technician
        await Put(bruno, mine[0].Id, TaskStatusEnum.Done, mine[0].RowVersion);                              // one of mine is Done

        async Task<PagedResult<TaskListItemDto>> List(string query) =>
            (await bruno.GetFromJsonAsync<PagedResult<TaskListItemDto>>($"/api/v1/tasks?{query}", Json))!;

        var all = await List($"technicianId={login.TechnicianId}&search={marker}&pageSize=100");
        var assignedOnly = await List($"technicianId={login.TechnicianId}&search={marker}&status=Assigned&pageSize=100");
        var page1 = await List($"technicianId={login.TechnicianId}&search={marker}&pageSize=2&page=1");
        var page2 = await List($"technicianId={login.TechnicianId}&search={marker}&pageSize=2&page=2");
        var noFilter = await List($"search={marker}&pageSize=100");

        Assert.Equal(3, all.Total);
        Assert.Equal(2, assignedOnly.Total);
        Assert.Equal(3, page1.Total);
        Assert.Equal(2, page1.Items.Count);
        Assert.Single(page2.Items);
        Assert.Equal(3, page1.Items.Concat(page2.Items).Select(i => i.Id).Distinct().Count());
        Assert.Equal(5, noFilter.Total); // sanity: the filter really did narrow the result
        Assert.All(all.Items, i => Assert.Equal(login.TechnicianId, i.TechnicianId));
        // RowVersion on the list item matches the detail endpoint (what the offline client will send).
        var item = all.Items.First(i => i.Id == mine[1].Id);
        Assert.Equal(mine[1].RowVersion, item.RowVersion);
    }

    [Fact]
    public async Task GetTasks_NonIntegerTechnicianId_Returns400_AndNoToken_Returns401()
    {
        var (bruno, _) = await BrunoAsync();

        var bad = await bruno.GetAsync("/api/v1/tasks?technicianId=abc");
        var anonymous = await factory.CreateClient().GetAsync("/api/v1/tasks?technicianId=1");

        Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
    }

    // ---- US-6.6: login ids match the database ----

    [Fact]
    public async Task Login_UserIdAndTechnicianId_MatchDatabaseRows()
    {
        var (_, bruno) = await BrunoAsync();
        var (_, alice) = await ManagerAsync();

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<FieldTaskDbContext>();
        var dbBruno = await db.Users.AsNoTracking().SingleAsync(u => u.Username == "bruno");
        var dbAlice = await db.Users.AsNoTracking().SingleAsync(u => u.Username == "alice");

        Assert.Equal(dbBruno.Id, bruno.UserId);
        Assert.Equal(dbBruno.TechnicianId, bruno.TechnicianId);
        Assert.Equal(dbAlice.Id, alice.UserId);
        Assert.Null(alice.TechnicianId);
        Assert.Equal("Bruno Silva", (await db.Technicians.SingleAsync(t => t.Id == bruno.TechnicianId)).Name);
    }

    // ---- US-13.2 / 13.3: suggest is not idempotent, even if a client sends the header ----

    [Fact]
    public async Task Suggest_WithIdempotencyKeyHeader_IsNeverReplayedOrStored_AndStillNeedsAuth()
    {
        using var aiFactory = factory.WithWebHostBuilder(builder =>
        {
            builder.ConfigureAppConfiguration((_, c) => c.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["RateLimiting:Suggest:TokenLimit"] = "10",
                ["RateLimiting:Suggest:TokensPerPeriod"] = "10",
            }));
            builder.ConfigureTestServices(s => s.AddScoped<IAiSuggestionService, FakeAiSuggestionService>());
        });
        var client = aiFactory.CreateClient();
        await AuthApiFactory.AuthenticateAsync(client, "alice", "manager123");
        var key = Guid.NewGuid().ToString();

        HttpRequestMessage Req()
        {
            var r = new HttpRequestMessage(HttpMethod.Post, "/api/v1/tasks/suggest")
            { Content = JsonContent.Create(new SuggestTaskRequestDto("The pump in building B is leaking.")) };
            r.Headers.Add("Idempotency-Key", key);
            return r;
        }

        var first = await client.SendAsync(Req());
        var second = await client.SendAsync(Req());
        var anonymous = await aiFactory.CreateClient().PostAsJsonAsync("/api/v1/tasks/suggest",
            new SuggestTaskRequestDto("The pump in building B is leaking."));

        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        Assert.Equal(HttpStatusCode.OK, second.StatusCode);
        Assert.False(second.Headers.Contains("Idempotency-Replayed"));
        Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        using var scope = aiFactory.Services.CreateScope();
        Assert.False(await scope.ServiceProvider.GetRequiredService<FieldTaskDbContext>()
            .IdempotencyRecords.AnyAsync(r => r.Key == key));
        // Draft only: suggest wrote no task.
        Assert.False(await scope.ServiceProvider.GetRequiredService<FieldTaskDbContext>()
            .ServiceTasks.AnyAsync(t => t.Title == "Fake draft"));
    }
}

public class SeederBackfillGapTests
{
    [Fact]
    public async Task Seed_UserAlreadyLinkedToAnotherTechnician_IsNotOverwritten()
    {
        using var testDb = new SqlServerTestDatabase();
        int chidiTechId;
        using (var first = testDb.CreateContext())
        {
            DbSeeder.Seed(first);
            chidiTechId = (await first.Technicians.SingleAsync(t => t.Name == "Chidi Okafor")).Id;
            await first.Users.Where(u => u.Username == "bruno")
                .ExecuteUpdateAsync(s => s.SetProperty(u => u.TechnicianId, (int?)null));
            await first.Users.Where(u => u.Username == "chidi")
                .ExecuteUpdateAsync(s => s.SetProperty(u => u.TechnicianId, (int?)null));
            // chidi's login is manually linked to chidi's technician; bruno's is open for the backfill.
            await first.Users.Where(u => u.Username == "chidi")
                .ExecuteUpdateAsync(s => s.SetProperty(u => u.TechnicianId, (int?)chidiTechId));
        }

        using var db = testDb.CreateContext();
        DbSeeder.Seed(db);

        var users = await db.Users.AsNoTracking().ToDictionaryAsync(u => u.Username);
        Assert.Equal(chidiTechId, users["chidi"].TechnicianId);
        Assert.NotNull(users["bruno"].TechnicianId);
        Assert.Null(users["alice"].TechnicianId);
    }

    [Fact]
    public async Task Seed_BackfillWithMissingTechnicianRow_DoesNotThrowAndLeavesUserUnlinked()
    {
        using var testDb = new SqlServerTestDatabase();
        using (var first = testDb.CreateContext())
        {
            DbSeeder.Seed(first);
            await first.Users.ExecuteUpdateAsync(s => s.SetProperty(u => u.TechnicianId, (int?)null));
            await first.Technicians.Where(t => t.Name == "Bruno Silva").ExecuteDeleteAsync();
        }

        using var db = testDb.CreateContext();
        DbSeeder.Seed(db);

        var users = await db.Users.AsNoTracking().ToDictionaryAsync(u => u.Username);
        Assert.Null(users["bruno"].TechnicianId);
        Assert.NotNull(users["chidi"].TechnicianId);
    }

    [Fact]
    public async Task DeletingATechnician_SetsUserTechnicianIdToNull_NotCascadeDelete()
    {
        using var testDb = new SqlServerTestDatabase();
        using var db = testDb.CreateContext();
        DbSeeder.Seed(db);

        await db.Technicians.Where(t => t.Name == "Bruno Silva").ExecuteDeleteAsync();

        var bruno = await db.Users.AsNoTracking().SingleAsync(u => u.Username == "bruno"); // user still exists
        Assert.Null(bruno.TechnicianId);
    }
}
