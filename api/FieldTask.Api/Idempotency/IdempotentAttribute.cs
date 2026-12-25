using Microsoft.AspNetCore.Mvc.Filters;

namespace FieldTask.Api.Idempotency;

// Opt-in per action: [Idempotent] makes a write safe to retry. A factory (not the filter itself) so the
// filter gets its scoped dependencies (DbContext-backed store) from DI.
[AttributeUsage(AttributeTargets.Method | AttributeTargets.Class, AllowMultiple = false)]
public sealed class IdempotentAttribute : Attribute, IFilterFactory
{
    // The filter holds per-request state in locals only, but it takes scoped services: don't cache instances.
    public bool IsReusable => false;

    public IFilterMetadata CreateInstance(IServiceProvider serviceProvider) =>
        serviceProvider.GetRequiredService<IdempotencyFilter>();
}
