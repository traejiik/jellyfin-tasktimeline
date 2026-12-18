using System.Text.Json;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TaskTimeline.Jellyfin;

public sealed record RecordedRun(DateTime StartedAt, DateTime EndedAt, string Outcome);

public interface IRunHistory
{
    IReadOnlyList<RecordedRun> Recent(string taskId);
}

/// <summary>
/// Keeps each task's most recent runs, because Jellyfin itself keeps only the last result.
/// History starts when the plugin is installed and stores no error text.
/// </summary>
public sealed class RunHistoryStore : IRunHistory, IDisposable
{
    public const int RunsPerTask = 5;
    public const int MaxTasks = 500;
    private const int MaxTaskIdLength = 128;
    private static readonly HashSet<string> Outcomes = ["Completed", "Failed", "Cancelled", "Aborted"];
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private readonly string _path;
    private readonly ILogger<RunHistoryStore> _logger;
    private readonly object _gate = new();
    private readonly SemaphoreSlim _writer = new(1, 1);
    private Dictionary<string, List<RecordedRun>> _runs = new(StringComparer.Ordinal);

    public RunHistoryStore(IApplicationPaths paths, ILogger<RunHistoryStore> logger)
        : this(Path.Combine(paths.PluginConfigurationsPath, "Jellyfin.Plugin.TaskTimeline.RunHistory.json"), logger)
    {
    }

    public RunHistoryStore(string path, ILogger<RunHistoryStore> logger)
    {
        _path = path;
        _logger = logger;
    }

    public IReadOnlyList<RecordedRun> Recent(string taskId)
    {
        lock (_gate)
        {
            return _runs.TryGetValue(taskId, out var runs) ? runs.ToArray() : [];
        }
    }

    public async Task LoadAsync(CancellationToken cancellationToken)
    {
        if (!File.Exists(_path))
        {
            return;
        }

        Dictionary<string, List<RecordedRun>> loaded;
        try
        {
            await using var stream = File.OpenRead(_path);
            var raw = await JsonSerializer.DeserializeAsync<Dictionary<string, RecordedRun[]?>>(stream, JsonOptions, cancellationToken).ConfigureAwait(false);
            loaded = Validate(raw);
        }
        catch (Exception exception) when (exception is JsonException or IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(exception, "Task Timeline could not read its run history at {Path}; recent runs start empty and the file is replaced on the next completed task", _path);
            return;
        }

        lock (_gate)
        {
            _runs = loaded;
        }
    }

    public async Task RecordAsync(string taskId, RecordedRun run, CancellationToken cancellationToken)
    {
        if (!IsValid(taskId, run))
        {
            _logger.LogDebug("Task Timeline ignored an incomplete run result for task {TaskId}", taskId);
            return;
        }

        Dictionary<string, RecordedRun[]> snapshot;
        lock (_gate)
        {
            if (!_runs.TryGetValue(taskId, out var runs))
            {
                if (_runs.Count >= MaxTasks)
                {
                    _logger.LogWarning("Task Timeline run history is full ({MaxTasks} tasks); not recording task {TaskId}", MaxTasks, taskId);
                    return;
                }

                runs = [];
                _runs[taskId] = runs;
            }

            runs.RemoveAll(x => x.StartedAt == run.StartedAt);
            runs.Insert(0, run);
            runs.Sort((a, b) => b.StartedAt.CompareTo(a.StartedAt));
            if (runs.Count > RunsPerTask)
            {
                runs.RemoveRange(RunsPerTask, runs.Count - RunsPerTask);
            }

            snapshot = _runs.ToDictionary(x => x.Key, x => x.Value.ToArray(), StringComparer.Ordinal);
        }

        await _writer.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            // Write a sibling file first so a crash never leaves a half-written history.
            var temporary = _path + ".tmp";
            Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
            await using (var stream = File.Create(temporary))
            {
                await JsonSerializer.SerializeAsync(stream, snapshot, JsonOptions, cancellationToken).ConfigureAwait(false);
            }

            File.Move(temporary, _path, overwrite: true);
        }
        finally
        {
            _writer.Release();
        }
    }

    public void Dispose() => _writer.Dispose();

    private static Dictionary<string, List<RecordedRun>> Validate(Dictionary<string, RecordedRun[]?>? raw)
    {
        var result = new Dictionary<string, List<RecordedRun>>(StringComparer.Ordinal);
        foreach (var (taskId, runs) in raw ?? [])
        {
            if (result.Count >= MaxTasks || runs is null)
            {
                continue;
            }

            var valid = runs.Where(run => IsValid(taskId, run))
                .Select(run => run with { StartedAt = Utc(run.StartedAt), EndedAt = Utc(run.EndedAt) })
                .DistinctBy(run => run.StartedAt)
                .OrderByDescending(run => run.StartedAt)
                .Take(RunsPerTask)
                .ToList();
            if (valid.Count > 0)
            {
                result[taskId] = valid;
            }
        }

        return result;
    }

    private static bool IsValid(string taskId, RecordedRun? run) =>
        !string.IsNullOrWhiteSpace(taskId) && taskId.Length <= MaxTaskIdLength && run is not null
        && run.StartedAt != DateTime.MinValue && run.EndedAt >= run.StartedAt && Outcomes.Contains(run.Outcome);

    private static DateTime Utc(DateTime value) => value.Kind == DateTimeKind.Utc ? value : DateTime.SpecifyKind(value.ToUniversalTime(), DateTimeKind.Utc);
}
