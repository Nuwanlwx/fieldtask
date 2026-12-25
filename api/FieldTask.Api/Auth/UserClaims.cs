using System.Security.Claims;
using FieldTask.Api.Services;

namespace FieldTask.Api.Auth;

public class MissingUserIdException() : InvalidOperationException("Token has no user id.");

// The one place that knows how identity claims are spelled in the token. Inbound claim mapping is
// left on, so the JWT "sub" arrives as ClaimTypes.NameIdentifier.
public static class UserClaims
{
    public const string TechnicianId = "technicianId";

    public static int? GetUserId(this ClaimsPrincipal user)
    {
        var raw = user.FindFirstValue(ClaimTypes.NameIdentifier) ?? user.FindFirstValue("sub");
        return int.TryParse(raw, out var id) ? id : null;
    }

    public static int? GetTechnicianId(this ClaimsPrincipal user) =>
        int.TryParse(user.FindFirstValue(TechnicianId), out var id) ? id : null;

    // Tokens issued before the claims existed have no user id; behind [Authorize] that means "log in again".
    // [Idempotent] answers that 401 itself, so the throw below is only the safety net for an action that
    // calls this without the filter: ExceptionHandlingMiddleware maps MissingUserIdException to a 401.
    public static TaskActor ToTaskActor(this ClaimsPrincipal user) =>
        new(
            user.GetUserId() ?? throw new MissingUserIdException(),
            user.IsInRole("Manager"),
            user.GetTechnicianId());
}
