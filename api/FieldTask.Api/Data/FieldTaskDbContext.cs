using FieldTask.Api.Domain.Entities;
using Microsoft.EntityFrameworkCore;

namespace FieldTask.Api.Data;

public class FieldTaskDbContext(DbContextOptions<FieldTaskDbContext> options) : DbContext(options)
{
    public DbSet<Technician> Technicians => Set<Technician>();
    public DbSet<ServiceTask> ServiceTasks => Set<ServiceTask>();
    public DbSet<TaskNote> TaskNotes => Set<TaskNote>();
    public DbSet<User> Users => Set<User>();
    public DbSet<IdempotencyRecord> IdempotencyRecords => Set<IdempotencyRecord>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {

        modelBuilder.Entity<ServiceTask>(entity =>
        {
            entity.HasIndex(t => t.Status);
            entity.HasIndex(t => t.TechnicianId);

            // Optimistic concurrency: IsRowVersion() both maps this to SQL Server's native
            // rowversion column type (auto-generated and changed by the engine on every write)
            // and marks it as a concurrency token, so EF adds "AND RowVersion = @original" to
            // every UPDATE/DELETE. IsConcurrencyToken() alone would only do the latter half.
            entity.Property(t => t.RowVersion).IsRowVersion();

            entity.HasOne(t => t.Technician)
                  .WithMany(tech => tech.Tasks)
                  .HasForeignKey(t => t.TechnicianId)
                  .OnDelete(DeleteBehavior.SetNull);

            entity.HasMany(t => t.Notes)
                  .WithOne(n => n.ServiceTask)
                  .HasForeignKey(n => n.ServiceTaskId)
                  .OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<User>(entity =>
        {
            entity.HasIndex(u => u.Username).IsUnique();

            entity.HasOne(u => u.Technician)
                  .WithMany()
                  .HasForeignKey(u => u.TechnicianId)
                  .OnDelete(DeleteBehavior.SetNull);

            // One login per technician; managers (NULL) are not constrained. Enforced in the DB,
            // not only in C#.
            entity.HasIndex(u => u.TechnicianId)
                  .IsUnique()
                  .HasFilter("[TechnicianId] IS NOT NULL");
        });

        modelBuilder.Entity<IdempotencyRecord>(entity =>
        {
            // Header values are validated to [A-Za-z0-9-_.:], 1..64, so non-unicode is enough.
            // Binary collation: keys are case-sensitive ("abc" and "ABC" are different keys), whatever the
            // database default is (SQL Server's default is case-insensitive).
            entity.Property(r => r.Key).HasMaxLength(64).IsUnicode(false).UseCollation("Latin1_General_100_BIN2").IsRequired();
            entity.Property(r => r.RequestHash).HasMaxLength(64).IsFixedLength().IsUnicode(false).IsRequired();
            entity.Property(r => r.ResponseContentType).HasMaxLength(100);
            entity.Property(r => r.ResponseLocation).HasMaxLength(2048);

            entity.HasOne<User>()
                  .WithMany()
                  .HasForeignKey(r => r.UserId)
                  .OnDelete(DeleteBehavior.Cascade);

            // The unique index is what guarantees "exactly one concurrent request executes".
            entity.HasIndex(r => new { r.UserId, r.Key }).IsUnique();

            // For the cleanup job (delete where ExpiresAt <= now).
            entity.HasIndex(r => r.ExpiresAt);
        });

        base.OnModelCreating(modelBuilder);
    }
}
