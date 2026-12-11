using Microsoft.EntityFrameworkCore;
using EliteApp.API.Models;

namespace EliteApp.API.Data;

public class AppDbContext : DbContext
{
    public AppDbContext(DbContextOptions<AppDbContext> options) : base(options) { }

    public DbSet<User> Users { get; set; }
    public DbSet<Job> Jobs { get; set; }
    public DbSet<JobNote> JobNotes { get; set; }
    public DbSet<Message> Messages { get; set; }
    public DbSet<PasswordResetToken> PasswordResetTokens { get; set; }
    public DbSet<AdminInvite> AdminInvites { get; set; }
    public DbSet<Payment> Payments { get; set; }

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        base.OnModelCreating(modelBuilder);
        
        // Ensure email is unique
        modelBuilder.Entity<User>()
            .HasIndex(u => u.Email)
            .IsUnique();

        // Phone-based password reset identifies the account by this column alone.
        // Not unique: nothing stops two accounts from registering the same number.
        modelBuilder.Entity<User>()
            .HasIndex(u => u.PhoneNormalized);

        modelBuilder.Entity<PasswordResetToken>()
            .HasIndex(t => t.Token)
            .IsUnique();

        // Both the failed-attempt bookkeeping and the purge job filter on "live" tokens
        // (unused and unexpired); without this the predicate falls back to a table scan.
        modelBuilder.Entity<PasswordResetToken>()
            .HasIndex(t => new { t.Used, t.ExpiresAt });

        // Job query patterns
        modelBuilder.Entity<Job>()
            .Property<uint>("xmin")
            .IsRowVersion();

        modelBuilder.Entity<Job>()
            .HasIndex(j => new { j.CustomerId, j.CreatedAt });

        modelBuilder.Entity<Job>()
            .HasIndex(j => new { j.VendorId, j.CreatedAt });

        modelBuilder.Entity<Job>()
            .HasIndex(j => new { j.Status, j.AssignedAt });

        modelBuilder.Entity<Job>()
            .HasIndex(j => new { j.ParentJobId, j.CreatedAt });

        // Messaging query patterns
        modelBuilder.Entity<Message>()
            .HasIndex(m => new { m.ReceiverId, m.IsRead, m.Timestamp });

        modelBuilder.Entity<Message>()
            .HasIndex(m => new { m.SenderId, m.ReceiverId, m.Timestamp });

        modelBuilder.Entity<Message>()
            .HasIndex(m => new { m.ReceiverId, m.Timestamp });

        modelBuilder.Entity<Message>()
            .HasIndex(m => new { m.SenderId, m.Timestamp });

        modelBuilder.Entity<AdminInvite>()
            .HasIndex(i => i.TokenHash)
            .IsUnique();

        modelBuilder.Entity<AdminInvite>()
            .HasIndex(i => i.Email);

        // One Stripe PaymentIntent maps to exactly one Payment row — webhook idempotency relies on this.
        modelBuilder.Entity<Payment>()
            .Property<uint>("xmin")
            .IsRowVersion();

        modelBuilder.Entity<Payment>()
            .HasIndex(p => p.StripePaymentIntentId)
            .IsUnique();

        modelBuilder.Entity<Payment>()
            .HasIndex(p => new { p.JobId, p.Status });
    }
}
