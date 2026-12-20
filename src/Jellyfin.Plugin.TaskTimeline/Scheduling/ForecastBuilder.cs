using System.Globalization;
using Jellyfin.Plugin.TaskTimeline.Api;

namespace Jellyfin.Plugin.TaskTimeline.Scheduling;

public sealed class ForecastBuilder
{
    public const int RecentRunLimit = 5;

    public ForecastResponse Build(IReadOnlyList<TaskInput> snapshot, DateTimeOffset now, TimeZoneInfo zone, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var end = now.AddDays(7);
        var tasks = new List<ForecastTask>();
        var triggers = new List<ForecastTrigger>();
        var occurrences = new List<ForecastOccurrence>();
        foreach (var task in snapshot)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var execution = LastExecution(task.LastExecution);
            var load = TaskLoad.From(task.Stats ?? KnownStats(task, now.UtcDateTime), task.Key, now.UtcDateTime);
            var progress = task.State == "Running" && task.ProgressPercentage is { } value && double.IsFinite(value) && value is >= 0 and <= 100
                ? (double?)value : null;
            tasks.Add(new(task.TaskId, task.Name, task.Category, task.State, progress, execution, RecentRuns(task, execution), load, task.Enabled));
            for (var i = 0; i < task.Triggers.Count; i++)
            {
                var trigger = task.Triggers[i];
                // Response-local indices avoid assumptions about native trigger IDs.
                var sourceId = $"s{triggers.Count}";
                var interval = trigger.Type == "IntervalTrigger";
                // When a disabled task's trigger fires, Jellyfin returns without running it or re-arming the trigger.
                var projection = !task.Enabled ? new CalendarProjection("disabled", "taskDisabled", [])
                    : interval ? IntervalProjector.Project(trigger, task.TriggersArmedAt, KnownRuns(task), now, end, cancellationToken)
                    : CalendarProjector.Project(trigger, now, end, zone, cancellationToken);
                triggers.Add(new(sourceId, task.TaskId, trigger.Type, Summary(trigger), projection.Status, projection.ReasonCode, TimeLimitMs(trigger.MaxRuntimeTicks)));
                foreach (var start in projection.Starts)
                {
                    var duration = execution?.DurationMs;
                    occurrences.Add(new($"o{occurrences.Count}", task.TaskId, sourceId, start, interval ? "intervalTimer" : "calendarRule",
                        duration, EndAfter(start, duration), EndAfter(start, Longest(duration, load.LongestMs))));
                }
            }
        }

        var ordered = occurrences.OrderBy(x => x.ProjectedStart).ToArray();
        var zoneId = !zone.HasIanaId && TimeZoneInfo.TryConvertWindowsIdToIanaId(zone.Id, out var ianaId) ? ianaId : zone.Id;
        return new(now.UtcDateTime, now.UtcDateTime, end.UtcDateTime, zoneId, tasks, triggers, ordered, OverlapDetector.Find(ordered, cancellationToken));
    }

    private static DateTime? EndAfter(DateTime start, long? durationMs) =>
        durationMs is { } ms && ms <= (DateTime.MaxValue.Ticks - start.Ticks) / TimeSpan.TicksPerMillisecond
            ? start.AddTicks(ms * TimeSpan.TicksPerMillisecond) : null;

    private static long? Longest(long? last, long? longest) => last is null ? longest : longest is null ? last : Math.Max(last.Value, longest.Value);

    // Without recorded lengths, such as before the first save, the runs at hand still count.
    private static RunStats KnownStats(TaskInput task, DateTime now) => KnownRuns(task).DistinctBy(run => run.StartedAt)
        .Select(run => (run.Outcome, Duration: LastExecution(run)?.DurationMs))
        .Where(run => run.Duration is { } ms && RunStats.Counts(run.Outcome, ms))
        .Aggregate(RunStats.Empty(now), (stats, run) => stats.Add(run.Duration!.Value));

    private static ExecutionInput[] KnownRuns(TaskInput task) =>
        (task.RecentRuns ?? []).Concat(task.LastExecution is null ? [] : [task.LastExecution]).ToArray();

    // Recorded runs plus Jellyfin's last result, which covers runs from before the plugin started recording.
    private static ForecastExecution[] RecentRuns(TaskInput task, ForecastExecution? last)
    {
        var runs = (task.RecentRuns ?? []).Select(LastExecution).OfType<ForecastExecution>().ToList();
        if (last is not null && !runs.Any(run => run.StartedAt == last.StartedAt))
        {
            runs.Add(last);
        }

        return runs.OrderByDescending(run => run.StartedAt ?? DateTime.MinValue).Take(RecentRunLimit).ToArray();
    }

    private static long? TimeLimitMs(long? ticks) => ticks is > 0 ? ticks.Value / TimeSpan.TicksPerMillisecond : null;

    private static ForecastExecution? LastExecution(ExecutionInput? input)
    {
        if (input is null)
        {
            return null;
        }

        DateTime? started = input.StartedAt == DateTime.MinValue ? null : DateTime.SpecifyKind(input.StartedAt, DateTimeKind.Utc);
        DateTime? ended = input.EndedAt == DateTime.MinValue ? null : DateTime.SpecifyKind(input.EndedAt, DateTimeKind.Utc);
        long? duration = started is { } start && ended is { } end && end >= start
            ? (end.Ticks - start.Ticks) / TimeSpan.TicksPerMillisecond : null;
        return new(started, ended, input.Outcome, duration);
    }

    // Worded as Jellyfin's own Scheduled Tasks page words each trigger, so the two read the same.
    private static string Summary(TriggerInput trigger)
    {
        var time = trigger.TimeOfDayTicks is >= 0 and < TimeSpan.TicksPerDay
            ? TimeOfDay(TimeSpan.FromTicks(trigger.TimeOfDayTicks.Value)) : "invalid time";
        return trigger.Type switch
        {
            "DailyTrigger" => $"Daily at {time}",
            "WeeklyTrigger" => $"{trigger.DayOfWeek}s at {time}",
            "IntervalTrigger" => trigger.IntervalTicks is > 0 ? IntervalSummary(trigger.IntervalTicks.Value) : "Invalid interval",
            "StartupTrigger" => "On application startup",
            _ => $"Unsupported trigger ({trigger.Type})"
        };
    }

    private static string TimeOfDay(TimeSpan time) =>
        time.ToString(time.Seconds == 0 && time.Milliseconds == 0 ? @"hh\:mm" : @"hh\:mm\:ss", CultureInfo.InvariantCulture);

    // Jellyfin counts intervals in hours, naming only the quarter-hour steps its dialog offers in minutes.
    private static string IntervalSummary(long ticks)
    {
        var hours = (double)ticks / TimeSpan.TicksPerHour;
        return hours switch
        {
            0.25 => "Every 15 minutes",
            0.5 => "Every 30 minutes",
            0.75 => "Every 45 minutes",
            1 => "Every hour",
            _ => $"Every {hours.ToString(CultureInfo.InvariantCulture)} hours"
        };
    }
}
