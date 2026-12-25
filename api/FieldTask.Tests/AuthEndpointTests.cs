using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using FieldTask.Api.Dtos;
using FieldTask.Tests.TestSupport;

namespace FieldTask.Tests;

public class AuthEndpointTests(AuthApiFactory factory) : IClassFixture<AuthApiFactory>
{
    [Fact]
    public async Task GetTasks_NoToken_ReturnsUnauthorized()
    {
        var client = factory.CreateClient();

        var response = await client.GetAsync("/api/v1/tasks");

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Login_ValidCredentials_ReturnsTokenAndRole()
    {
        var client = factory.CreateClient();

        var response = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginDto("alice", "manager123"));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var result = await response.Content.ReadFromJsonAsync<LoginResultDto>();
        Assert.NotNull(result);
        Assert.False(string.IsNullOrWhiteSpace(result!.Token));
        Assert.Equal("Manager", result.Role);
    }

    [Fact]
    public async Task Login_WrongPassword_ReturnsUnauthorized()
    {
        var client = factory.CreateClient();

        var response = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginDto("alice", "wrong-password"));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task DeleteTask_TechnicianToken_ReturnsForbidden()
    {
        var client = factory.CreateClient();
        var login = await LoginAsync(client, "bruno", "tech123");
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", login.Token);

        var response = await client.DeleteAsync("/api/v1/tasks/1");

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
    }

    [Fact]
    public async Task GetTasks_ManagerToken_ReturnsOk()
    {
        var client = factory.CreateClient();
        var login = await LoginAsync(client, "alice", "manager123");
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", login.Token);

        var response = await client.GetAsync("/api/v1/tasks");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Fact]
    public async Task Login_Technician_ReturnsUserIdAndTechnicianId()
    {
        var client = factory.CreateClient();

        var login = await LoginAsync(client, "bruno", "tech123");

        Assert.True(login.UserId > 0);
        Assert.NotNull(login.TechnicianId);
    }

    [Fact]
    public async Task Login_Manager_ReturnsUserIdAndNoTechnicianId()
    {
        var client = factory.CreateClient();

        var login = await LoginAsync(client, "alice", "manager123");

        Assert.True(login.UserId > 0);
        Assert.Null(login.TechnicianId);
    }

    [Fact]
    public async Task Token_Technician_HasSubAndTechnicianIdClaims()
    {
        var client = factory.CreateClient();

        var login = await LoginAsync(client, "bruno", "tech123");

        var token = AuthApiFactory.ReadToken(login.Token);
        Assert.Equal(login.UserId.ToString(), token.Claims.Single(c => c.Type == "sub").Value);
        Assert.Equal(login.TechnicianId.ToString(), token.Claims.Single(c => c.Type == "technicianId").Value);
    }

    [Fact]
    public async Task Token_Manager_HasSubAndNoTechnicianIdClaim()
    {
        var client = factory.CreateClient();

        var login = await LoginAsync(client, "alice", "manager123");

        var token = AuthApiFactory.ReadToken(login.Token);
        Assert.Equal(login.UserId.ToString(), token.Claims.Single(c => c.Type == "sub").Value);
        Assert.DoesNotContain(token.Claims, c => c.Type == "technicianId");
    }

    [Fact]
    public async Task Login_WithInjectedClock_IssuesTokenThatAuthenticates()
    {
        // The clock must start near real time: JwtBearer validates the lifetime against it.
        var clock = new FakeClock(DateTime.UtcNow);
        var client = factory.WithClock(clock).CreateClient();
        var login = await LoginAsync(client, "alice", "manager123");
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", login.Token);

        var response = await client.GetAsync("/api/v1/tasks");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(clock.UtcNow.AddHours(8), AuthApiFactory.ReadToken(login.Token).ValidTo, TimeSpan.FromSeconds(1));
    }

    [Fact]
    public async Task GetTasks_TechnicianIdFilter_ReturnsOnlyThatTechniciansTasks_WithRowVersion()
    {
        var client = factory.CreateClient();
        var login = await AuthApiFactory.AuthenticateAsBrunoAsync(client);

        var response = await client.GetAsync($"/api/v1/tasks?technicianId={login.TechnicianId}&pageSize=100");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var page = (await response.Content.ReadFromJsonAsync<PagedResult<TaskListItemDto>>(ApiTestJson.Options))!;
        Assert.NotEmpty(page.Items);
        Assert.All(page.Items, i =>
        {
            Assert.Equal(login.TechnicianId, i.TechnicianId);
            Assert.Equal(8, i.RowVersion.Length);
        });
    }

    private static async Task<LoginResultDto> LoginAsync(HttpClient client, string username, string password)
    {
        var response = await client.PostAsJsonAsync("/api/v1/auth/login", new LoginDto(username, password));
        var result = await response.Content.ReadFromJsonAsync<LoginResultDto>();
        return result!;
    }
}
