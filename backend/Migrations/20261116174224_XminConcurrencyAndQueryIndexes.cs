using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace EliteApp.API.Migrations
{
    /// <inheritdoc />
    public partial class XminConcurrencyAndQueryIndexes : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_Jobs_ParentJobId",
                table: "Jobs");

            migrationBuilder.DropColumn(
                name: "RowVersion",
                table: "Payments");

            migrationBuilder.DropColumn(
                name: "RowVersion",
                table: "Jobs");

            migrationBuilder.CreateIndex(
                name: "IX_Messages_ReceiverId_Timestamp",
                table: "Messages",
                columns: new[] { "ReceiverId", "Timestamp" });

            migrationBuilder.CreateIndex(
                name: "IX_Messages_SenderId_Timestamp",
                table: "Messages",
                columns: new[] { "SenderId", "Timestamp" });

            migrationBuilder.CreateIndex(
                name: "IX_Jobs_ParentJobId_CreatedAt",
                table: "Jobs",
                columns: new[] { "ParentJobId", "CreatedAt" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_Messages_ReceiverId_Timestamp",
                table: "Messages");

            migrationBuilder.DropIndex(
                name: "IX_Messages_SenderId_Timestamp",
                table: "Messages");

            migrationBuilder.DropIndex(
                name: "IX_Jobs_ParentJobId_CreatedAt",
                table: "Jobs");

            migrationBuilder.AddColumn<byte[]>(
                name: "RowVersion",
                table: "Payments",
                type: "bytea",
                rowVersion: true,
                nullable: true);

            migrationBuilder.AddColumn<byte[]>(
                name: "RowVersion",
                table: "Jobs",
                type: "bytea",
                rowVersion: true,
                nullable: true);

            migrationBuilder.CreateIndex(
                name: "IX_Jobs_ParentJobId",
                table: "Jobs",
                column: "ParentJobId");
        }
    }
}
