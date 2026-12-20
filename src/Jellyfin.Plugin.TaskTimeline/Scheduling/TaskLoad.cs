namespace Jellyfin.Plugin.TaskTimeline.Scheduling;

/// <summary>Run lengths recorded over <see cref="TaskLoad.Window"/>; a long run takes at least <see cref="TaskLoad.LongRunMs"/>.</summary>
public sealed record RunStats(int Runs, int LongRuns, long ShortTotalMs, long LongTotalMs, long LongestMs, DateTime ObservedSince)
{
    public static RunStats Empty(DateTime observedSince) => new(0, 0, 0, 0, 0, observedSince);

    /// <summary>
    /// A run that ended early and quickly says nothing about how long the task can take, so only completed
    /// runs and runs that were already long count.
    /// </summary>
    public static bool Counts(string outcome, long durationMs) => outcome == "Completed" || durationMs >= TaskLoad.LongRunMs;

    public RunStats Add(long durationMs)
    {
        var isLong = durationMs >= TaskLoad.LongRunMs;
        return this with
        {
            Runs = Runs + 1,
            LongRuns = LongRuns + (isLong ? 1 : 0),
            ShortTotalMs = ShortTotalMs + (isLong ? 0 : durationMs),
            LongTotalMs = LongTotalMs + (isLong ? durationMs : 0),
            LongestMs = Math.Max(LongestMs, durationMs)
        };
    }
}

/// <summary>How long a task can take, judged from its history rather than its last run.</summary>
public sealed record TaskLoad(string Weight, int Runs, int LongRuns, long? UsualMs, long? LongestMs)
{
    public const long LongRunMs = 60_000;

    /// <summary>Every run so far was quick, over long enough to trust it.</summary>
    public const string Light = "light";

    /// <summary>Usually quick, but it has run long.</summary>
    public const string Sometimes = "sometimes";

    /// <summary>Most runs are long.</summary>
    public const string Heavy = "heavy";

    /// <summary>No long run seen, but its work grows with the media library.</summary>
    public const string Likely = "likely";

    /// <summary>Too little history to tell a quick task from one with nothing to do.</summary>
    public const string Unknown = "unknown";

    public static readonly TimeSpan Window = TimeSpan.FromDays(90);
    private static readonly TimeSpan EnoughHistory = TimeSpan.FromDays(14);
    private const int EnoughRuns = 3;

    // Task keys are stable and not translated, unlike names and categories.
    private static readonly HashSet<string> LibraryTasks = new(StringComparer.Ordinal)
    {
        "RefreshLibrary", "RefreshChapterImages", "RefreshTrickplayImages", "KeyframeExtraction", "AudioNormalization",
        "DownloadSubtitles", "DownloadLyrics", "TaskExtractMediaSegments", "RefreshPeople", "IntroSkipperDetectSegmentsTask"
    };

    public static TaskLoad From(RunStats stats, string? key, DateTime now)
    {
        if (stats.LongRuns > 0)
        {
            var mostlyLong = stats.LongRuns * 2 > stats.Runs;
            var usual = mostlyLong ? stats.LongTotalMs / stats.LongRuns : stats.ShortTotalMs / (stats.Runs - stats.LongRuns);
            return new(mostlyLong ? Heavy : Sometimes, stats.Runs, stats.LongRuns, usual, stats.LongestMs);
        }

        // A quiet library task may only have had nothing new to process, so it needs the whole window to count as light.
        var isLibraryTask = key is not null && LibraryTasks.Contains(key);
        var trusted = stats.Runs >= EnoughRuns && now - stats.ObservedSince >= (isLibraryTask ? Window : EnoughHistory);
        var weight = trusted ? Light : isLibraryTask ? Likely : Unknown;
        return new(weight, stats.Runs, 0, stats.Runs == 0 ? null : stats.ShortTotalMs / stats.Runs, stats.Runs == 0 ? null : stats.LongestMs);
    }
}
