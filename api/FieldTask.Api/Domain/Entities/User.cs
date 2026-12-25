namespace FieldTask.Api.Domain.Entities;

public class User
{
    public int Id { get; set; }
    public string Username { get; set; } = string.Empty;
    public string PasswordHash { get; set; } = string.Empty;
    public string Role { get; set; } = string.Empty;

    // The technician this login belongs to. Null for managers (and any user without a technician
    // profile). A filtered unique index in FieldTaskDbContext allows at most one login per technician.
    public int? TechnicianId { get; set; }
    public Technician? Technician { get; set; }
}
