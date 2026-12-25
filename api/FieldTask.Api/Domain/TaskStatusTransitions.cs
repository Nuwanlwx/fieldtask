using FieldTask.Api.Domain.Enums;

namespace FieldTask.Api.Domain;

// Pure status-change policy (mirrored in the SPA for UX; the server is the authority).
// Ownership ("is this technician's task?") is a separate, earlier check in the service because it
// yields 403, not 422.
public static class TaskStatusTransitions
{
    public static bool IsAllowed(bool isManager, TaskStatusEnum current, TaskStatusEnum target, int? taskTechnicianId)
    {
        if (isManager)
        {
            // Keeps the invariant "Assigned implies a technician"; assigning stays with /assign.
            return !(target == TaskStatusEnum.Assigned && taskTechnicianId is null);
        }

        // Technician: only toggle between Assigned and Done (same status is a no-op write).
        return IsWorkState(current) && IsWorkState(target);
    }

    private static bool IsWorkState(TaskStatusEnum status) =>
        status is TaskStatusEnum.Assigned or TaskStatusEnum.Done;
}
