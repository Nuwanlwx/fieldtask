using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text;
using FieldTask.Api.Auth;
using FieldTask.Api.Domain.Entities;
using Microsoft.IdentityModel.Tokens;

namespace FieldTask.Api.Services;

public class JwtTokenService(IConfiguration config, IClock clock) : IJwtTokenService
{
    public string CreateToken(User user)
    {
        var signingKey = config["Jwt:SigningKey"]
            ?? throw new InvalidOperationException("Jwt:SigningKey is not configured.");

        var claims = new List<Claim>
        {
            new(JwtRegisteredClaimNames.Sub, user.Id.ToString()),
            new(ClaimTypes.Name, user.Username),
            new(ClaimTypes.Role, user.Role),
        };
        if (user.TechnicianId is { } technicianId)
            claims.Add(new Claim(UserClaims.TechnicianId, technicianId.ToString()));

        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(signingKey));
        var creds = new SigningCredentials(key, SecurityAlgorithms.HmacSha256);

        var token = new JwtSecurityToken(
            issuer: "FieldTask.Api",
            audience: "FieldTask.Web",
            claims: claims,
            expires: clock.UtcNow.AddHours(8),
            signingCredentials: creds);

        return new JwtSecurityTokenHandler().WriteToken(token);
    }
}
