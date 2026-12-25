using FieldTask.Api.Data;
using FieldTask.Api.Domain.Entities;
using FieldTask.Tests.TestSupport;
using Microsoft.EntityFrameworkCore;

namespace FieldTask.Tests;

public class UserTechnicianLinkTests
{
    [Fact]
    public async Task Seed_LinksBrunoAndChidi_LeavesAliceUnlinked()
    {
        using var testDb = new SqlServerTestDatabase();
        using var db = testDb.CreateContext();

        DbSeeder.Seed(db);

        var users = await db.Users.Include(u => u.Technician).ToDictionaryAsync(u => u.Username);
        Assert.Equal("Bruno Silva", users["bruno"].Technician!.Name);
        Assert.Equal("Chidi Okafor", users["chidi"].Technician!.Name);
        Assert.Null(users["alice"].TechnicianId);
    }

    [Fact]
    public async Task Seed_RunTwice_IsIdempotent()
    {
        using var testDb = new SqlServerTestDatabase();
        using var db = testDb.CreateContext();

        DbSeeder.Seed(db);
        DbSeeder.Seed(db);

        Assert.Equal(3, await db.Users.CountAsync());
        Assert.Equal(3, await db.Technicians.CountAsync());
        Assert.Equal(2, await db.Users.CountAsync(u => u.TechnicianId != null));
    }

    [Fact]
    public async Task Seed_ExistingDatabaseWithUnlinkedUsers_BackfillsLinks()
    {
        using var testDb = new SqlServerTestDatabase();
        using (var first = testDb.CreateContext())
        {
            DbSeeder.Seed(first);
            // Simulate a database seeded before the link existed.
            await first.Users.ExecuteUpdateAsync(s => s.SetProperty(u => u.TechnicianId, (int?)null));
        }

        using var db = testDb.CreateContext();
        DbSeeder.Seed(db);

        Assert.Equal(2, await db.Users.CountAsync(u => u.TechnicianId != null));
    }

    [Fact]
    public async Task UniqueIndex_TwoUsersForOneTechnician_IsRejected()
    {
        using var testDb = new SqlServerTestDatabase();
        using var db = testDb.CreateContext();
        var tech = new Technician { Name = "Shared", Skill = "x" };
        db.Technicians.Add(tech);
        await db.SaveChangesAsync();
        db.Users.AddRange(
            new User { Username = "u1", Role = "Technician", TechnicianId = tech.Id },
            new User { Username = "u2", Role = "Technician", TechnicianId = tech.Id });

        await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
    }

    [Fact]
    public async Task UniqueIndex_ManyUsersWithoutTechnician_AreAllowed()
    {
        using var testDb = new SqlServerTestDatabase();
        using var db = testDb.CreateContext();
        db.Users.AddRange(
            new User { Username = "m1", Role = "Manager" },
            new User { Username = "m2", Role = "Manager" });

        await db.SaveChangesAsync(); // filtered index ignores NULLs

        Assert.Equal(2, await db.Users.CountAsync());
    }
}
