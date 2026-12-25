using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FieldTask.Api.Migrations
{
    /// <inheritdoc />
    public partial class AddUserTechnicianLink : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<int>(
                name: "TechnicianId",
                table: "Users",
                type: "int",
                nullable: true);

            migrationBuilder.CreateIndex(
                name: "IX_Users_TechnicianId",
                table: "Users",
                column: "TechnicianId",
                unique: true,
                filter: "[TechnicianId] IS NOT NULL");

            migrationBuilder.AddForeignKey(
                name: "FK_Users_Technicians_TechnicianId",
                table: "Users",
                column: "TechnicianId",
                principalTable: "Technicians",
                principalColumn: "Id",
                onDelete: ReferentialAction.SetNull);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropForeignKey(
                name: "FK_Users_Technicians_TechnicianId",
                table: "Users");

            migrationBuilder.DropIndex(
                name: "IX_Users_TechnicianId",
                table: "Users");

            migrationBuilder.DropColumn(
                name: "TechnicianId",
                table: "Users");
        }
    }
}
