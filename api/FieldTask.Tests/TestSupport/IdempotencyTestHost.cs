using System.Net.Http.Json;
using FieldTask.Api.Data;
using FieldTask.Api.Dtos;
using FieldTask.Api.Services;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Serilog.Core;

namespace FieldTask.Tests.TestSupport;

// The real API pipeline on the fixture's throwaway database, plus the things idempotency tests need:
// a FakeClock the test controls, the probe endpoints, and a sink that captures log events.
public sealed class IdempotencyTestHost : IDisposable
{
    public FakeClock Clock { get; } = new(DateTime.UtcNow); // near real time: JwtBearer validates lifetime against it
    public IdempotencyProbe Probe { get; } = new();
    public CapturingLogSink Sink { get; } = new();
    public WebApplicationFactory<Program> Factory { get; }

    public IdempotencyTestHost(AuthApiFactory baseFactory, Dictionary<string, string?>? config = null)
    {
        Factory = baseFactory.WithWebHostBuilder(builder =>
        {
            if (config is not null)
                builder.ConfigureAppConfiguration((_, c) => c.AddInMemoryCollection(config));

            builder.ConfigureTestServices(services =>
            {
                services.RemoveAll<IClock>();
                services.AddSingleton<IClock>(Clock);
                services.AddSingleton(Probe);
                services.AddSingleton<ILogEventSink>(Sink);
                services.AddControllers().AddApplicationPart(typeof(IdempotencyProbeController).Assembly);
            });
        });
    }

    public async Task<(HttpClient Client, LoginResultDto Login)> ClientAsync(string username, string password)
    {
        var client = Factory.CreateClient();
        return (client, await AuthApiFactory.AuthenticateAsync(client, username, password));
    }

    public Task<(HttpClient Client, LoginResultDto Login)> BrunoAsync() => ClientAsync("bruno", "tech123");
    public Task<(HttpClient Client, LoginResultDto Login)> ChidiAsync() => ClientAsync("chidi", "tech123");
    public Task<(HttpClient Client, LoginResultDto Login)> ManagerAsync() => ClientAsync("alice", "manager123");

    // Manager creates a task and assigns it to the technician, so each test works on its own task.
    public async Task<TaskDetailDto> CreateAssignedTaskAsync(int technicianId)
    {
        var (manager, _) = await ManagerAsync();
        var created = await manager.PostAsJsonAsync("/api/v1/tasks", new CreateTaskDto("Idempotency test", 2), ApiTestJson.Options);
        var task = (await created.Content.ReadFromJsonAsync<TaskDetailDto>(ApiTestJson.Options))!;
        var assigned = await manager.PutAsJsonAsync(
            $"/api/v1/tasks/{task.Id}/assign", new AssignTaskDto(technicianId, task.RowVersion), ApiTestJson.Options);
        return (await assigned.Content.ReadFromJsonAsync<TaskDetailDto>(ApiTestJson.Options))!;
    }

    // Runs code with a DbContext from a fresh scope of the running app (to look at stored records).
    public async Task<T> WithDbAsync<T>(Func<FieldTaskDbContext, Task<T>> action)
    {
        using var scope = Factory.Services.CreateScope();
        return await action(scope.ServiceProvider.GetRequiredService<FieldTaskDbContext>());
    }

    public void Dispose() => Factory.Dispose();
}
