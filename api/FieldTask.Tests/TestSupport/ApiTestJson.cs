using System.Text.Json;
using System.Text.Json.Serialization;

namespace FieldTask.Tests.TestSupport;

// Same JSON settings as the API (enums as strings), so DTOs with TaskStatusEnum round-trip in tests.
public static class ApiTestJson
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        Converters = { new JsonStringEnumConverter() }
    };
}
