using System.Globalization;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace FieldTask.Api.RateLimiting;

public static class RateLimitPolicies
{
    // One constant, used by both the registration and [EnableRateLimiting] - no magic strings drifting apart.
    public const string AiSuggest = "ai-suggest";

    // PUT /tasks/{id}/status: bounds how many idempotency records one account can create and how often it can write.
    public const string Status = "status";
}

public static class RateLimitingExtensions
{
    public static IServiceCollection AddFieldTaskRateLimiting(this IServiceCollection services)
    {
        services.AddRateLimiter(options =>
        {
            // The default rejection status is 503, which tells clients "server broken", not "slow down".
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;

            options.OnRejected = async (context, ct) =>
            {
                var http = context.HttpContext;

                if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
                {
                    http.Response.Headers.RetryAfter =
                        ((int)Math.Ceiling(retryAfter.TotalSeconds)).ToString(CultureInfo.InvariantCulture);
                }

                // Go through IProblemDetailsService so the body matches every other error
                // and picks up the correlationId from the CustomizeProblemDetails hook in Program.cs.
                var problemDetails = http.RequestServices.GetRequiredService<IProblemDetailsService>();
                await problemDetails.WriteAsync(new ProblemDetailsContext
                {
                    HttpContext = http,
                    ProblemDetails = new ProblemDetails
                    {
                        Status = StatusCodes.Status429TooManyRequests,
                        Title = "Too many requests",
                        Detail = IsAiSuggest(http)
                            ? "You have reached the AI suggestion limit. Try again shortly."
                            : "You are sending requests too quickly. Try again shortly."
                    }
                });
            };

            // QueueLimit 0: fail fast. The AI call would hold a connection open while queued; a queued status
            // write would just hide the overload from a client that already knows how to back off on 429.
            AddPerUserTokenBucket(options, RateLimitPolicies.AiSuggest, "RateLimiting:Suggest",
                defaultTokenLimit: 5, defaultTokensPerPeriod: 5, defaultPeriodSeconds: 60);

            // Generous: a sync engine replaying an offline queue sends one request per queued change, in sequence.
            AddPerUserTokenBucket(options, RateLimitPolicies.Status, "RateLimiting:Status",
                defaultTokenLimit: 30, defaultTokensPerPeriod: 60, defaultPeriodSeconds: 60);
        });

        return services;
    }

    private static bool IsAiSuggest(HttpContext http) =>
        http.GetEndpoint()?.Metadata.GetMetadata<EnableRateLimitingAttribute>()?.PolicyName == RateLimitPolicies.AiSuggest;

    private static void AddPerUserTokenBucket(
        RateLimiterOptions options, string policyName, string configSection,
        int defaultTokenLimit, int defaultTokensPerPeriod, int defaultPeriodSeconds) =>
        options.AddPolicy(policyName, httpContext =>
        {
            // Partition per user, not per IP: behind the Container Apps ingress (Envoy) or carrier NAT,
            // many users can share one IP. The endpoints are [Authorize], so Name should always be set;
            // the fallback just avoids a crash.
            var partitionKey = httpContext.User.Identity?.Name ?? "anonymous";

            return RateLimitPartition.GetTokenBucketLimiter(partitionKey, _ =>
            {
                // Read config here (lazily, once per partition), not at startup - same reason as the
                // JwtBearer options in Program.cs: test overrides applied during Build() must be visible.
                var config = httpContext.RequestServices.GetRequiredService<IConfiguration>();

                return new TokenBucketRateLimiterOptions
                {
                    TokenLimit = config.GetValue($"{configSection}:TokenLimit", defaultTokenLimit),        // burst size
                    TokensPerPeriod = config.GetValue($"{configSection}:TokensPerPeriod", defaultTokensPerPeriod),
                    ReplenishmentPeriod = TimeSpan.FromSeconds(
                        config.GetValue($"{configSection}:ReplenishmentPeriodSeconds", defaultPeriodSeconds)),
                    QueueLimit = 0,
                    AutoReplenishment = true
                };
            });
        });
}
