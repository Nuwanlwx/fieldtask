using System.ComponentModel.DataAnnotations;

namespace FieldTask.Api.Idempotency;

// Non-secret settings, section "Idempotency" in appsettings.json (defaults here too).
public class IdempotencyOptions
{
    public const string SectionName = "Idempotency";

    // How long a stored response can be replayed (requirements Q7: 24 h).
    [Range(1, 24 * 30)]
    public int RetentionHours { get; set; } = 24;

    // How long an in-progress record is considered alive; after that a retry may take it over
    // (the server that claimed it presumably crashed).
    [Range(1, 3600)]
    public int LeaseSeconds { get; set; } = 30;

    // Responses larger than this are not stored: the record is abandoned and a retry executes again.
    [Range(1, 10 * 1024 * 1024)]
    public int MaxStoredResponseBytes { get; set; } = 65536;

    // Largest request body the filter will read and hash (413 above it). A status body is about 60 bytes.
    // Capped at the [RequestSizeLimit] on the action (which stops Kestrel earlier), so config cannot silently exceed it.
    [Range(1, DefaultMaxRequestBytes)]
    public int MaxRequestBytes { get; set; } = DefaultMaxRequestBytes;

    public const int DefaultMaxRequestBytes = 16 * 1024;

    [Range(1, 24 * 60)]
    public int CleanupIntervalMinutes { get; set; } = 60;
}
