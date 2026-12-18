namespace Jellyfin.Plugin.TaskTimeline.Scheduling;

/// <summary>
/// Estimates interval trigger starts the way Jellyfin 12.4's IntervalTrigger arms its timer: when armed at A
/// the due time is max(last run end, last fire, A + 1 minute) + interval, or A + 1 hour if the task has never
/// completed, with the wait capped at seven days. It is armed at startup and when triggers are saved
/// (the anchor), and again one second after each fire. Finishing a run or Run now never re-arms it.
/// </summary>
public static class IntervalProjector
{
    public const string Status = "estimated";
    public static readonly TimeSpan MatchTolerance = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan ReArmDelay = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan MinimumWait = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan NeverCompletedWait = TimeSpan.FromHours(1);
    private static readonly TimeSpan MaximumWait = TimeSpan.FromDays(7);
    private const int MaxStarts = 1000;

    public static CalendarProjection Project(
        TriggerInput trigger, DateTime? armedAt, IReadOnlyList<ExecutionInput> runs, DateTimeOffset now, DateTimeOffset end, CancellationToken cancellationToken)
    {
        if (trigger.IntervalTicks is not > 0)
        {
            return new("unsupported", "invalidIntervalRule", []);
        }

        if (armedAt is null)
        {
            return new("timingUnknown", "intervalAnchorUnavailable", []);
        }

        var interval = TimeSpan.FromTicks(trigger.IntervalTicks.Value);
        var ended = runs.Where(r => r.EndedAt != DateTime.MinValue).Select(r => Utc(r.EndedAt)).Order().ToArray();
        var started = runs.Where(r => r.StartedAt != DateTime.MinValue).Select(r => Utc(r.StartedAt)).Where(s => s > armedAt.Value).Distinct().Order().ToArray();

        DateTime Due(DateTime armed, DateTime lastFire)
        {
            if (!ended.Any(e => e <= armed))
            {
                return armed + Cap(NeverCompletedWait);
            }

            var lastEnd = ended.Last(e => e <= armed);
            var from = new[] { lastEnd, lastFire, armed + MinimumWait }.Max();
            return armed + Cap(from + interval - armed);
        }

        DateTime Next(DateTime fire) => Due(fire + ReArmDelay, fire);

        var due = Due(Utc(armedAt.Value), DateTime.MinValue);
        var steps = 0;

        // A recorded run that starts at a predicted fire is that fire: re-anchor there so drift never builds up.
        foreach (var start in started)
        {
            while (due < start - MatchTolerance && due < now.UtcDateTime)
            {
                due = Next(due);
                Check(ref steps, cancellationToken);
            }

            if ((start - due).Duration() <= MatchTolerance)
            {
                due = Next(start);
            }
        }

        while (due < now.UtcDateTime)
        {
            due = Next(due);
            Check(ref steps, cancellationToken);
        }

        var starts = new List<DateTime>();
        while (due < end.UtcDateTime && starts.Count < MaxStarts)
        {
            starts.Add(due);
            due = Next(due);
        }

        return new(Status, null, starts);
    }

    private static TimeSpan Cap(TimeSpan wait) => wait > MaximumWait ? MaximumWait : wait;

    private static DateTime Utc(DateTime value) => value.Kind == DateTimeKind.Utc ? value : DateTime.SpecifyKind(value, DateTimeKind.Utc);

    private static void Check(ref int steps, CancellationToken cancellationToken)
    {
        if (++steps % 1024 == 0)
        {
            cancellationToken.ThrowIfCancellationRequested();
        }
    }
}
