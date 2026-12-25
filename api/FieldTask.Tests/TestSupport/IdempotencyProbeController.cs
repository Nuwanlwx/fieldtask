using FieldTask.Api.Controllers;
using FieldTask.Api.Idempotency;
using FieldTask.Api.RateLimiting;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace FieldTask.Tests.TestSupport;

// Test-only endpoints that carry [Idempotent], so the filter can be exercised with actions that are
// slow, throw, return 5xx and so on, without touching production controllers. They are added to the
// application only by IdempotencyTestHost (AddApplicationPart); the real app never sees them.
// It also demonstrates requirement US-5.8: another endpoint needs only the attribute.

public record ProbeRequest(string Value);

public record ProbeResponse(int Execution, string Value);

// Singleton shared between the test and the controller.
public class IdempotencyProbe
{
    private int _executions;
    private int _failuresRemaining;

    public int Executions => Volatile.Read(ref _executions);

    public int NextExecution() => Interlocked.Increment(ref _executions);

    // "slow" actions wait on Gate; Entered is released once per request that reached the action.
    public TaskCompletionSource Gate { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public SemaphoreSlim Entered { get; } = new(0);

    public void FailNext(int times) => Volatile.Write(ref _failuresRemaining, times);

    public bool TryConsumeFailure()
    {
        while (true)
        {
            var current = Volatile.Read(ref _failuresRemaining);
            if (current <= 0) return false;
            if (Interlocked.CompareExchange(ref _failuresRemaining, current - 1, current) == current) return true;
        }
    }
}

[ApiController]
[Route("api/v1/test-idempotency")]
[Authorize]
public class IdempotencyProbeController(IdempotencyProbe probe) : ControllerBase
{
    [HttpPost("ok")]
    [Idempotent]
    public ActionResult<ProbeResponse> OkAction(ProbeRequest request) =>
        Ok(new ProbeResponse(probe.NextExecution(), request.Value));

    [HttpPost("slow")]
    [Idempotent]
    public async Task<ActionResult<ProbeResponse>> Slow(ProbeRequest request)
    {
        var execution = probe.NextExecution();
        probe.Entered.Release();
        await probe.Gate.Task;
        return Ok(new ProbeResponse(execution, request.Value));
    }

    // Throws while FailNext(n) has failures left, then behaves like "ok".
    [HttpPost("boom")]
    [Idempotent]
    public ActionResult<ProbeResponse> Boom(ProbeRequest request)
    {
        var execution = probe.NextExecution();
        if (probe.TryConsumeFailure())
            throw new InvalidOperationException("probe failure");
        return Ok(new ProbeResponse(execution, request.Value));
    }

    [HttpPost("unavailable")]
    [Idempotent]
    public ActionResult<ProbeResponse> Unavailable(ProbeRequest request)
    {
        var execution = probe.NextExecution();
        if (probe.TryConsumeFailure())
            return Problem(statusCode: StatusCodes.Status503ServiceUnavailable, title: "probe unavailable");
        return Ok(new ProbeResponse(execution, request.Value));
    }

    [HttpPost("conflict")]
    [Idempotent]
    public ActionResult ConflictAction(ProbeRequest request)
    {
        probe.NextExecution();
        return this.ConcurrencyConflict(new { request.Value });
    }

    [HttpPost("created")]
    [Idempotent]
    public ActionResult<ProbeResponse> CreatedAction(ProbeRequest request)
    {
        var execution = probe.NextExecution();
        return Created($"/api/v1/test-idempotency/{execution}", new ProbeResponse(execution, request.Value));
    }

    // Bigger than any small MaxStoredResponseBytes a test configures.
    [HttpPost("big")]
    [Idempotent]
    public ActionResult<ProbeResponse> Big(ProbeRequest request) =>
        Ok(new ProbeResponse(probe.NextExecution(), new string('x', 2000)));

    [HttpPost("manager-only")]
    [Authorize(Policy = "ManagerOnly")]
    [Idempotent]
    public ActionResult<ProbeResponse> ManagerOnly(ProbeRequest request) =>
        Ok(new ProbeResponse(probe.NextExecution(), request.Value));

    [HttpPost("limited")]
    [EnableRateLimiting(RateLimitPolicies.AiSuggest)]
    [Idempotent]
    public ActionResult<ProbeResponse> Limited(ProbeRequest request) =>
        Ok(new ProbeResponse(probe.NextExecution(), request.Value));
}
