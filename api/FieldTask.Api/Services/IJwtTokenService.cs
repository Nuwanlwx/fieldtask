using FieldTask.Api.Domain.Entities;

namespace FieldTask.Api.Services;

public interface IJwtTokenService
{
    string CreateToken(User user);
}
