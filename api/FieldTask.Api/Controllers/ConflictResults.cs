using Microsoft.AspNetCore.Mvc;

namespace FieldTask.Api.Controllers;

// One 409 shape for every optimistic-concurrency conflict. The server's current version of the
// entity travels in "extensions.current" so the client needs no follow-up GET (which could already
// see a newer version) and the engine needs no op-specific parsing.
public static class ConflictResults
{
    public const string CurrentExtension = "current";

    public static ObjectResult ConcurrencyConflict(this ControllerBase controller, object? current,
        string detail = "The task was changed by someone else since you loaded it.")
    {
        // ProblemDetailsFactory runs CustomizeProblemDetails, so correlationId is added like for every other error.
        var problem = controller.ProblemDetailsFactory.CreateProblemDetails(
            controller.HttpContext,
            statusCode: StatusCodes.Status409Conflict,
            title: "Concurrency conflict",
            detail: detail);
        problem.Extensions[CurrentExtension] = current;

        return new ObjectResult(problem) { StatusCode = StatusCodes.Status409Conflict };
    }
}
