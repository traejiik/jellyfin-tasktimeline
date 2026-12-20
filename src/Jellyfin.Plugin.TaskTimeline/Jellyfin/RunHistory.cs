using System.Text.Json;
using Jellyfin.Plugin.TaskTimeline.Scheduling;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TaskTimeline.Jellyfin;

public sealed record RecordedRun(DateTime StartedAt, DateTime EndedAt, string Outcome);

public interface IRunHistory
{
    /// <summary>The task's newest runs, for display.</summary>
    IReadOnlyList<RecordedRun> Recent(string taskId);

    /// <summary>The task's run lengths over <see cref="TaskLoad.Window"/>, or null if none were recorded.</summary>
    RunStats? Stats(string taskId);
}

/// <summary>
/// Keeps each task's most recent runs, and daily totals of its run lengths, because Jellyfin itself keeps
/// only the last result. History starts when the plugin is installed and stores no error text.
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
    private readonly TimeProvider _time;
    private readonly object _gate = new();
    private readonly SemaphoreSlim _writer = new(1, 1);
    private Dictionary<string, TaskHistory> _tasks = new(StringComparer.Ordinal);

    public RunHistoryStore(IApplicationPaths paths, ILogger<RunHistoryStore> logger)
        : this(Path.Combine(paths.PluginConfigurationsPath, "Jellyfin.Plugin.TaskTimeline.RunHistory.json"), logger)
    {
    }

    public RunHistoryStore(string path, ILogger<RunHistoryStore> logger, TimeProvider? time = null)
    {
        _path = path;
        _logger = logger;
        _time = time ?? TimeProvider.System;
    }

    private DateTime Now => _time.GetUtcNow().UtcDateTime;

    public IReadOnlyList<RecordedRun> Recent(string taskId)
    {
        lock (_gate)
        {
            return _tasks.TryGetValue(taskId, out var history) ? history.Recent : [];
        }
    }

    public RunStats? Stats(string taskId)
    {
        lock (_gate)
        {
            if (!_tasks.TryGetValue(taskId, out var history))
            {
                return null;
            }

            var oldest = OldestDay();
            return history.Days.Where(day => day.Day >= oldest).Aggregate(RunStats.Empty(history.ObservedSince), (total, day) => total with
            {
                Runs = total.Runs + day.Runs,
                LongRuns = total.LongRuns + day.LongRuns,
                ShortTotalMs = total.ShortTotalMs + day.ShortMs,
                LongTotalMs = total.LongTotalMs + day.LongMs,
                LongestMs = Math.Max(total.LongestMs, day.LongestMs)
            });
        }
    }

    public async Task LoadAsync(CancellationToken cancellationToken)
    {
        if (!File.Exists(_path))
        {
            return;
        }

        Dictionary<string, TaskHistory> loaded;
        try
        {
            await using var stream = File.OpenRead(_path);
            var raw = await JsonSerializer.DeserializeAsync<Dictionary<string, JsonElement>>(stream, JsonOptions, cancellationToken).ConfigureAwait(false);
            loaded = Validate(raw);
        }
        catch (Exception exception) when (exception is JsonException or IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(exception, "Task Timeline could not read its run history at {Path}; run history starts empty and the file is replaced on the next completed task", _path);
            return;
        }

        lock (_gate)
        {
            _tasks = loaded;
        }
    }

    public async Task RecordAsync(string taskId, RecordedRun run, CancellationToken cancellationToken)
    {
        if (!IsValid(taskId, run))
        {
            _logger.LogDebug("Task Timeline ignored an incomplete run result for task {TaskId}", taskId);
            return;
        }

        lock (_gate)
        {
            if (!_tasks.TryGetValue(taskId, out var history))
            {
                if (_tasks.Count >= MaxTasks)
                {
                    _logger.LogWarning("Task Timeline run history is full ({MaxTasks} tasks); not recording task {TaskId}", MaxTasks, taskId);
                    return;
                }

                // Observation starts now, not at the run: an old last result says nothing about the time since.
                history = new([], [], Now, DateTime.MinValue);
            }

            if (history.Recent.Contains(run))
            {
                return; // Each startup offers every task's last result again.
            }

            _tasks[taskId] = Append(history, run);
        }

        await SaveAsync(cancellationToken).ConfigureAwait(false);
    }

    public void Dispose() => _writer.Dispose();

    private async Task SaveAsync(CancellationToken cancellationToken)
    {
        await _writer.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            // Copied once this save has its turn, so a slower earlier save can never overwrite a newer one.
            Dictionary<string, TaskHistory> snapshot;
            lock (_gate)
            {
                snapshot = new(_tasks, StringComparer.Ordinal);
            }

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

    private DateOnly OldestDay() => DateOnly.FromDateTime(Now - TaskLoad.Window);

    private TaskHistory Append(TaskHistory history, RecordedRun run)
    {
        var recent = Newest(history.Recent.Where(x => x.StartedAt != run.StartedAt).Append(run));
        var durationMs = (run.EndedAt - run.StartedAt).Ticks / TimeSpan.TicksPerMillisecond;

        // A task's runs never overlap, so anything at or before the newest counted start was counted already.
        if (run.StartedAt <= history.CountedThrough || !RunStats.Counts(run.Outcome, durationMs))
        {
            return history with { Recent = recent };
        }

        var oldest = OldestDay();
        var date = DateOnly.FromDateTime(run.StartedAt);
        var today = history.Days.FirstOrDefault(x => x.Day == date) ?? new DayRuns(date, 0, 0, 0, 0, 0);
        var total = new RunStats(today.Runs, today.LongRuns, today.ShortMs, today.LongMs, today.LongestMs, history.ObservedSince).Add(durationMs);
        var days = history.Days.Where(x => x.Day != date)
            .Append(new(date, total.Runs, total.LongRuns, total.ShortTotalMs, total.LongTotalMs, total.LongestMs))
            .Where(x => x.Day >= oldest).OrderBy(x => x.Day).ToArray();
        return new(recent, days, history.ObservedSince, run.StartedAt);
    }

    private Dictionary<string, TaskHistory> Validate(Dictionary<string, JsonElement>? raw)
    {
        var result = new Dictionary<string, TaskHistory>(StringComparer.Ordinal);
        foreach (var (taskId, element) in raw ?? [])
        {
            if (result.Count >= MaxTasks || !IsTaskId(taskId))
            {
                continue;
            }

            // Development builds before run lengths were kept stored only the list of recent runs.
            if (element.ValueKind == JsonValueKind.Array)
            {
                var runs = ValidRuns(element.Deserialize<RecordedRun?[]>(JsonOptions));
                if (runs.Length > 0)
                {
                    result[taskId] = runs.Reverse().Aggregate(new TaskHistory([], [], Now, DateTime.MinValue), Append);
                }
            }
            else if (element.ValueKind == JsonValueKind.Object && element.Deserialize<TaskHistory>(JsonOptions) is { } stored)
            {
                var now = Now;
                var observed = Utc(stored.ObservedSince);
                var counted = Utc(stored.CountedThrough);
                result[taskId] = new(
                    ValidRuns(stored.Recent),
                    ValidDays(stored.Days),
                    observed == DateTime.MinValue || observed > now ? now : observed,
                    counted > now ? now : counted);
            }
        }

        return result;
    }

    private static RecordedRun[] ValidRuns(IReadOnlyList<RecordedRun?>? runs) =>
        Newest((runs ?? []).OfType<RecordedRun>().Where(IsValidRun).Select(run => run with { StartedAt = Utc(run.StartedAt), EndedAt = Utc(run.EndedAt) }));

    private static RecordedRun[] Newest(IEnumerable<RecordedRun> runs) =>
        runs.DistinctBy(run => run.StartedAt).OrderByDescending(run => run.StartedAt).Take(RunsPerTask).ToArray();

    private DayRuns[] ValidDays(IReadOnlyList<DayRuns?>? days)
    {
        var oldest = OldestDay();
        var newest = DateOnly.FromDateTime(Now).AddDays(1);
        return (days ?? []).OfType<DayRuns>()
            .Where(x => x.Day >= oldest && x.Day <= newest && x.Runs > 0 && x.LongRuns >= 0 && x.LongRuns <= x.Runs
                && x.ShortMs >= 0 && x.LongMs >= 0 && x.LongestMs >= 0 && x.LongRuns > 0 == x.LongestMs >= TaskLoad.LongRunMs)
            .DistinctBy(x => x.Day).OrderBy(x => x.Day).ToArray();
    }

    private static bool IsTaskId(string taskId) => !string.IsNullOrWhiteSpace(taskId) && taskId.Length <= MaxTaskIdLength;

    private static bool IsValid(string taskId, RecordedRun? run) => IsTaskId(taskId) && run is not null && IsValidRun(run);

    private static bool IsValidRun(RecordedRun run) =>
        run.StartedAt != DateTime.MinValue && run.EndedAt >= run.StartedAt && Outcomes.Contains(run.Outcome);

    private static DateTime Utc(DateTime value) => value.Kind switch
    {
        DateTimeKind.Utc => value,
        DateTimeKind.Local => value.ToUniversalTime(),
        _ => DateTime.SpecifyKind(value, DateTimeKind.Utc)
    };

    private sealed record DayRuns(DateOnly Day, int Runs, int LongRuns, long ShortMs, long LongMs, long LongestMs);

    private sealed record TaskHistory(RecordedRun[] Recent, DayRuns[] Days, DateTime ObservedSince, DateTime CountedThrough);
}
