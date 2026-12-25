using System.IdentityModel.Tokens.Jwt;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using FieldTask.Api.Dtos;
using FieldTask.Api.Services;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Data.SqlClient;
using Microsoft.Extensions.Configuration;

namespace FieldTask.Tests.TestSupport;

// Boots the real API in-memory (real middleware pipeline, real [Authorize] checks) against a
// fresh, throwaway SQL Server database - same disposable-database approach as
// SqlServerTestDatabase, but driven through Program.cs's own startup (migrate + seed) instead
// of EnsureCreated(), since the seeded Users (alice/bruno) are what the auth tests log in as.
public sealed class AuthApiFactory : WebApplicationFactory<Program>
{
    public const string TestSigningKey = "test-only-signing-key-used-for-auth-endpoint-tests-32bytes+";

    // Same CI override as SqlServerTestDatabase - see its comment.
    private static string BaseConnectionString =>
        Environment.GetEnvironmentVariable("TEST_DB_CONNECTION")
        ?? "Server=.;Trusted_Connection=True;TrustServerCertificate=True";

    private readonly string _databaseName = $"FieldTaskTests_{Guid.NewGuid():N}";

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.ConfigureAppConfiguration((_, config) =>
        {
            config.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Jwt:SigningKey"] = TestSigningKey,
                ["ConnectionStrings:Default"] = $"{BaseConnectionString};Database={_databaseName}",
            });
        });
    }

    // Same pipeline and database, but IClock replaced by a FakeClock the test controls.
    // Start the clock near DateTime.UtcNow: JwtBearer validates token lifetime against real time.
    public WebApplicationFactory<Program> WithClock(FakeClock clock) =>
        WithWebHostBuilder(builder => builder.ConfigureTestServices(services =>
        {
            services.RemoveAll<IClock>();
            services.AddSingleton<IClock>(clock);
        }));

    public static async Task<LoginResultDto> LoginAsync(HttpClient client, string username, string password)
    {
        var response = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginDto(username, password));
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<LoginResultDto>())!;
    }

    // Logs in and sets the bearer token on the client; returns the login result (token, ids).
    public static async Task<LoginResultDto> AuthenticateAsync(HttpClient client, string username, string password)
    {
        var login = await LoginAsync(client, username, password);
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", login.Token);
        return login;
    }

    // Seeded accounts (see DbSeeder): alice = Manager, bruno / chidi = Technician linked to a technician.
    public static Task<LoginResultDto> AuthenticateAsManagerAsync(HttpClient client) =>
        AuthenticateAsync(client, "alice", "manager123");

    public static Task<LoginResultDto> AuthenticateAsBrunoAsync(HttpClient client) =>
        AuthenticateAsync(client, "bruno", "tech123");

    public static Task<LoginResultDto> AuthenticateAsChidiAsync(HttpClient client) =>
        AuthenticateAsync(client, "chidi", "tech123");

    // Reads the claims out of an issued token without validating it (for asserting what we put in).
    public static JwtSecurityToken ReadToken(string token) => new JwtSecurityTokenHandler().ReadJwtToken(token);

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        if (!disposing) return;

        using var connection = new SqlConnection($"{BaseConnectionString};Database=master");
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = $"""
            IF DB_ID('{_databaseName}') IS NOT NULL
            BEGIN
                ALTER DATABASE [{_databaseName}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
                DROP DATABASE [{_databaseName}];
            END
            """;
        command.ExecuteNonQuery();
    }
}
