using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using FieldTask.Api.Auth;
using FieldTask.Api.Domain.Entities;
using FieldTask.Api.Services;
using FieldTask.Tests.TestSupport;
using Microsoft.Extensions.Configuration;

namespace FieldTask.Tests;

public class JwtTokenServiceTests
{
    private static JwtTokenService Build(FakeClock clock) =>
        new(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["Jwt:SigningKey"] = AuthApiFactory.TestSigningKey })
            .Build(), clock);

    private static JwtSecurityToken Read(string token) => new JwtSecurityTokenHandler().ReadJwtToken(token);

    [Fact]
    public void CreateToken_ExpiryComesFromClock_PlusEightHours()
    {
        var clock = new FakeClock(new DateTime(2030, 5, 1, 9, 0, 0, DateTimeKind.Utc));
        var user = new User { Id = 4, Username = "bruno", Role = "Technician" };

        Assert.Equal(new DateTime(2030, 5, 1, 17, 0, 0, DateTimeKind.Utc), Read(Build(clock).CreateToken(user)).ValidTo);

        clock.Advance(TimeSpan.FromHours(2));
        Assert.Equal(new DateTime(2030, 5, 1, 19, 0, 0, DateTimeKind.Utc), Read(Build(clock).CreateToken(user)).ValidTo);
    }

    [Fact]
    public void UserClaims_RoundTripThroughToken()
    {
        var jwt = Read(Build(new FakeClock(DateTime.UtcNow)).CreateToken(
            new User { Id = 7, Username = "bruno", Role = "Technician", TechnicianId = 12 }));
        // Mirror the inbound mapping JwtBearer applies: sub -> NameIdentifier.
        var principal = new ClaimsPrincipal(new ClaimsIdentity(
            jwt.Claims.Select(c => c.Type == "sub" ? new Claim(ClaimTypes.NameIdentifier, c.Value) : c), "test"));

        Assert.Equal(7, principal.GetUserId());
        Assert.Equal(12, principal.GetTechnicianId());
    }

    [Fact]
    public void GetUserId_FallsBackToSub()
    {
        var principal = new ClaimsPrincipal(new ClaimsIdentity([new Claim("sub", "5")], "test"));

        Assert.Equal(5, principal.GetUserId());
        Assert.Null(principal.GetTechnicianId());
    }

    [Fact]
    public void ToTaskActor_NoUserId_Throws()
    {
        var principal = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.Name, "old")], "test"));

        Assert.Throws<FieldTask.Api.Auth.MissingUserIdException>(() => principal.ToTaskActor());
    }

    [Fact]
    public void ToTaskActor_Manager_IsManagerWithoutTechnician()
    {
        var principal = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim(ClaimTypes.NameIdentifier, "1"), new Claim(ClaimTypes.Role, "Manager")], "test"));

        Assert.Equal(new TaskActor(1, true, null), principal.ToTaskActor());
    }
}
