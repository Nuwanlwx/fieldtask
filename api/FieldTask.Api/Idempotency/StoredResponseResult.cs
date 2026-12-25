using System.Text;
using Microsoft.AspNetCore.Mvc;

namespace FieldTask.Api.Idempotency;

// Writes a stored response back exactly as it was first sent (status, content type, Location, body),
// plus "Idempotency-Replayed: true" so the client (and logs) can tell a replay from a first execution.
public class StoredResponseResult(StoredResponse stored) : IActionResult
{
    public const string ReplayedHeader = "Idempotency-Replayed";

    public async Task ExecuteResultAsync(ActionContext context)
    {
        var response = context.HttpContext.Response;

        response.StatusCode = stored.StatusCode;
        response.Headers[ReplayedHeader] = "true";

        if (!string.IsNullOrEmpty(stored.ContentType))
            response.ContentType = stored.ContentType;

        if (!string.IsNullOrEmpty(stored.Location))
            response.Headers.Location = stored.Location;

        if (!string.IsNullOrEmpty(stored.Body))
        {
            var bytes = Encoding.UTF8.GetBytes(stored.Body);
            response.ContentLength = bytes.Length;
            await response.Body.WriteAsync(bytes, context.HttpContext.RequestAborted);
        }
    }
}
