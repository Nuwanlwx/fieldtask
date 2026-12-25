using FieldTask.Api.Auth;
using FieldTask.Api.Domain.Enums;
using FieldTask.Api.Dtos;
using FieldTask.Api.Idempotency;
using FieldTask.Api.Services;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Authorization;
using FieldTask.Api.RateLimiting;
using Microsoft.AspNetCore.RateLimiting;

namespace FieldTask.Api.Controllers;

[ApiController]
[Route("api/v1/tasks")]
[Authorize]
public class TasksController(ITaskService taskService, IAiSuggestionService aiSuggestionService) : ControllerBase
{
    // GET /api/v1/tasks?page=1&pageSize=10&status=Open&search=pump
    [HttpGet]
    public async Task<ActionResult<PagedResult<TaskListItemDto>>> GetTasks(
        int page = 1,
        int pageSize = 10,
        TaskStatusEnum? status = null,
        string? search = null,
        int? technicianId = null,
        CancellationToken ct = default)
    {
        var result = await taskService.GetTasksAsync(page, pageSize, status, search, technicianId, ct);
        return Ok(result);
    }

    // GET /api/v1/tasks/5
    [HttpGet("{id:int}")]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    public async Task<ActionResult<TaskDetailDto>> GetTask(int id, CancellationToken ct)
    {
        var task = await taskService.GetTaskByIdAsync(id, ct);
        if (task is null)
            return TaskNotFound(id);

        return Ok(task);
    }

    // POST /api/v1/tasks
    [HttpPost]
    [ProducesResponseType<TaskDetailDto>(StatusCodes.Status201Created)]
    public async Task<ActionResult<TaskDetailDto>> CreateTask(CreateTaskDto dto, CancellationToken ct)
    {
        var created = await taskService.CreateTaskAsync(dto, ct);
        return CreatedAtAction(nameof(GetTask), new { id = created.Id }, created);
    }

    // PUT /api/v1/tasks/5/assign
    [HttpPut("{id:int}/assign")]
    // Manager: any task to any technician. Technician: only an unassigned task, only to themselves (else 403).
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status403Forbidden)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status409Conflict)]
    public async Task<ActionResult<TaskDetailDto>> AssignTask(int id, AssignTaskDto dto, CancellationToken ct)
    {
        var result = await taskService.AssignTaskAsync(id, dto, User.ToTaskActor(), ct);

        switch (result.Outcome)
        {
            case AssignOutcome.Success:
                return Ok(result.Task);

            case AssignOutcome.TaskNotFound:
                return TaskNotFound(id);

            case AssignOutcome.Forbidden:
                return Problem(
                    statusCode: StatusCodes.Status403Forbidden,
                    title: "Forbidden",
                    detail: "Technicians can only assign an unassigned task to themselves.");

            case AssignOutcome.TechnicianNotFound:
                return Problem(
                    statusCode: StatusCodes.Status400BadRequest,
                    title: "Technician not found",
                    detail: $"No technician with id {dto.TechnicianId} exists.");

            case AssignOutcome.ConcurrencyConflict:
                return this.ConcurrencyConflict(
                    result.Task,
                    "The task was changed by someone else since you loaded it. Reload it and try again.");

            default:
                throw new InvalidOperationException($"Unhandled outcome: {result.Outcome}");
        }
    }

    // PUT /api/v1/tasks/5/status
    // Ownership (technicians only on their own tasks) is resource-level, so it lives in the service.
    // [Idempotent]: needs an Idempotency-Key header; a retry with the same key and body replays the first response.
    [HttpPut("{id:int}/status")]
    [RequestSizeLimit(IdempotencyOptions.DefaultMaxRequestBytes)] // authorization-stage filter: runs before the idempotency filter reads the body
    [EnableRateLimiting(RateLimitPolicies.Status)]                // per user; the limiter is middleware, so a 429 never creates a record
    [Idempotent]
    [ProducesResponseType<TaskDetailDto>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status429TooManyRequests)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status403Forbidden)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status409Conflict)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status413PayloadTooLarge)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status422UnprocessableEntity)]
    public async Task<ActionResult<TaskDetailDto>> ChangeStatus(int id, ChangeTaskStatusDto dto, CancellationToken ct)
    {
        // No user-id check here: [Idempotent]'s filter already answers 401 for a token without "sub".
        // [Required] on Status guarantees a value here.
        var result = await taskService.ChangeStatusAsync(id, dto.Status!.Value, dto.RowVersion, User.ToTaskActor(), ct);

        switch (result.Outcome)
        {
            case ChangeStatusOutcome.Success:
                return Ok(result.Task);

            case ChangeStatusOutcome.TaskNotFound:
                return TaskNotFound(id);

            case ChangeStatusOutcome.Forbidden:
                return Problem(
                    statusCode: StatusCodes.Status403Forbidden,
                    title: "Forbidden",
                    detail: "You can only change the status of tasks assigned to you.");

            case ChangeStatusOutcome.ConcurrencyConflict:
                return this.ConcurrencyConflict(result.Task);

            case ChangeStatusOutcome.TransitionNotAllowed:
                return Problem(
                    statusCode: StatusCodes.Status422UnprocessableEntity,
                    title: "Status change not allowed",
                    detail: "This status change is not allowed for your role or for the task's current state.");

            default:
                throw new InvalidOperationException($"Unhandled outcome: {result.Outcome}");
        }
    }

    // DELETE /api/v1/tasks/5
    [Authorize(Policy = "ManagerOnly")]
    [HttpDelete("{id:int}")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    public async Task<IActionResult> DeleteTask(int id, CancellationToken ct)
    {
        var deleted = await taskService.DeleteTaskAsync(id, ct);
        if (!deleted)
            return TaskNotFound(id);

        return NoContent();
    }

    // POST /api/v1/tasks/suggest
    [Authorize]
    [HttpPost("suggest")]
    [EnableRateLimiting(RateLimitPolicies.AiSuggest)]
    public async Task<ActionResult<TaskSuggestionDto>> SuggestTask(SuggestTaskRequestDto dto, CancellationToken ct)
    {
        var suggestion = await aiSuggestionService.SuggestTaskAsync(dto.ComplaintText, ct);
        return Ok(suggestion);
    }


    // One place to build the 404 body, so every "not found" looks the same.
    private ObjectResult TaskNotFound(int id) =>
        Problem(
            statusCode: StatusCodes.Status404NotFound,
            title: "Task not found",
            detail: $"No task with id {id} exists.");
}
