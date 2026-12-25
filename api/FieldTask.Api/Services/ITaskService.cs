using FieldTask.Api.Domain.Enums;
using FieldTask.Api.Dtos;

namespace FieldTask.Api.Services;

public interface ITaskService
{
    Task<PagedResult<TaskListItemDto>> GetTasksAsync(
        int page, int pageSize, TaskStatusEnum? status, string? search, int? technicianId = null, CancellationToken ct = default);

    Task<TaskDetailDto?> GetTaskByIdAsync(int id, CancellationToken ct = default);

    Task<TaskDetailDto> CreateTaskAsync(CreateTaskDto dto, CancellationToken ct = default);

    Task<AssignTaskResult> AssignTaskAsync(int id, AssignTaskDto dto, TaskActor actor, CancellationToken ct = default);

    Task<ChangeStatusResult> ChangeStatusAsync(
        int id, TaskStatusEnum status, byte[] rowVersion, TaskActor actor, CancellationToken ct = default);

    Task<bool> DeleteTaskAsync(int id, CancellationToken ct = default);
}

public enum AssignOutcome { Success, TaskNotFound, Forbidden, TechnicianNotFound, ConcurrencyConflict }

// Task: Success -> the updated task; ConcurrencyConflict -> the server's current task (may be null if it was deleted).
public record AssignTaskResult(AssignOutcome Outcome, TaskDetailDto? Task);

// Who is acting, taken from the validated token (never from the request body).
public record TaskActor(int UserId, bool IsManager, int? TechnicianId);

public enum ChangeStatusOutcome { Success, TaskNotFound, Forbidden, ConcurrencyConflict, TransitionNotAllowed }

// Task: Success -> updated task; ConcurrencyConflict -> the server's current task; otherwise null
// (TransitionNotAllowed carries no task: the controller's 422 does not use one).
public record ChangeStatusResult(ChangeStatusOutcome Outcome, TaskDetailDto? Task);
