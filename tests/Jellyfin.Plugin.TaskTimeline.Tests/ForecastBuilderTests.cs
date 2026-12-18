using Jellyfin.Plugin.TaskTimeline.Scheduling;
using Xunit;

namespace Jellyfin.Plugin.TaskTimeline.Tests;

public class ForecastBuilderTests
{
    [Fact]
    public void ReturnsBrowserCompatibleIanaIdForWindowsServerTimezone()
    {
        var zone = TimeZoneInfo.FindSystemTimeZoneById("Pacific Standard Time");
        var result = new ForecastBuilder().Build([], Now, zone, default);
        Assert.Equal("America/Los_Angeles", result.ServerTimeZone);
    }

    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-10-28T10:00:00Z");

    [Theory]
    [InlineData(864000000000L, "Every 24 hours")]
    [InlineData(432000000000L, "Every 12 hours")]
    [InlineData(6048000000000L, "Every 168 hours")]
    [InlineData(54000000000L, "Every 1.5 hours")]
    [InlineData(36000000000L, "Every hour")]
    [InlineData(9000000000L, "Every 15 minutes")]
    [InlineData(18000000000L, "Every 30 minutes")]
    [InlineData(27000000000L, "Every 45 minutes")]
    [InlineData(600000000L, "Every 0.016666666666666666 hours")]
    public void DescribesIntervalRulesInReadableWords(long ticks, string expected)
    {
        var response = new ForecastBuilder().Build([Task("a", new TriggerInput("IntervalTrigger", IntervalTicks: ticks))], Now, TimeZoneInfo.Utc, default);
        Assert.Equal(expected, response.Triggers.Single().Summary);
        Assert.Equal("timingUnknown", response.Triggers.Single().ProjectionStatus);
        Assert.Empty(response.Occurrences);
    }

    [Fact]
    public void PreservesUnknownSourcesAndTasksWithoutTriggers()
    {
        var task = Task("a", new("IntervalTrigger", null, null, TimeSpan.TicksPerHour), new("StartupTrigger"), new("FutureTrigger"));
        var result = new ForecastBuilder().Build([task, Task("b")], Now, TimeZoneInfo.Utc, default);
        Assert.Equal(2, result.Tasks.Count);
        Assert.Equal(new[] { "timingUnknown", "eventBased", "unsupported" }, result.Triggers.Select(x => x.ProjectionStatus));
        Assert.Empty(result.Occurrences);
        Assert.Equal(Now.UtcDateTime, result.RangeStart);
        Assert.Equal(Now.AddHours(168).UtcDateTime, result.RangeEnd);
    }

    [Theory]
    [InlineData("Running", 0d, 0d)]
    [InlineData("Running", 100d, 100d)]
    [InlineData("Running", -1, null)]
    [InlineData("Running", 101, null)]
    [InlineData("Idle", 75, null)]
    public void UsesOnlyValidRunningProgress(string state, double progress, double? expected)
    {
        var result = new ForecastBuilder().Build([Task("a") with { State = state, ProgressPercentage = progress }], Now, TimeZoneInfo.Utc, default);
        Assert.Equal(expected, result.Tasks.Single().ProgressPercentage);
    }

    [Fact]
    public void MissingOrNonFiniteProgressIsIndeterminate()
    {
        foreach (var progress in new double?[] { null, double.NaN, double.PositiveInfinity })
        {
            var result = new ForecastBuilder().Build([Task("a") with { State = "Running", ProgressPercentage = progress }], Now, TimeZoneInfo.Utc, default);
            Assert.Null(result.Tasks.Single().ProgressPercentage);
        }
    }

    [Theory]
    [InlineData("Completed", 60000)]
    [InlineData("Failed", 60000)]
    [InlineData("Cancelled", 60000)]
    [InlineData("Completed", 0)]
    [InlineData("Completed", -1)]
    public void KeepsLastOutcomeAndValidDuration(string outcome, long milliseconds)
    {
        var task = Task("a", new TriggerInput("DailyTrigger", TimeSpan.FromHours(12).Ticks)) with
        {
            LastExecution = new(Now.AddHours(-1).UtcDateTime, Now.AddHours(-1).AddMilliseconds(milliseconds).UtcDateTime, outcome)
        };
        var result = new ForecastBuilder().Build([task], Now, TimeZoneInfo.Utc, default);
        Assert.Equal(outcome, result.Tasks.Single().LastExecution!.Outcome);
        Assert.Equal(milliseconds < 0 ? null : (long?)milliseconds, result.Tasks.Single().LastExecution!.DurationMs);
        Assert.All(result.Occurrences, x => Assert.Equal(milliseconds < 0 ? null : (long?)milliseconds, x.LastRecordedDurationMs));
    }

    [Fact]
    public void DuplicateSourcesRemainSeparateWithResolvableReferences()
    {
        var rule = new TriggerInput("DailyTrigger", TimeSpan.FromHours(12).Ticks);
        var result = new ForecastBuilder().Build([Task("a", rule, rule)], Now, TimeZoneInfo.Utc, default);
        Assert.Equal(2, result.Triggers.Select(x => x.SourceId).Distinct().Count());
        Assert.Equal(14, result.Occurrences.Count);
        Assert.Equal(14, result.Occurrences.Select(x => x.OccurrenceId).Distinct().Count());
        Assert.All(result.Occurrences, x => Assert.Contains(result.Triggers, s => s.SourceId == x.SourceId));
        Assert.Empty(result.Overlaps);
    }

    [Fact]
    public void CancellationDoesNotReturnPartialSuccess()
    {
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();
        Assert.Throws<OperationCanceledException>(() => new ForecastBuilder().Build([], Now, TimeZoneInfo.Utc, cancellation.Token));
    }

    [Fact]
    public void MissingResultTimestampsDoNotSupplyADuration()
    {
        var task = Task("a", new TriggerInput("DailyTrigger", TimeSpan.FromHours(12).Ticks)) with
        {
            LastExecution = new(DateTime.MinValue, Now.UtcDateTime, "Failed")
        };
        var result = new ForecastBuilder().Build([task], Now, TimeZoneInfo.Utc, default);
        Assert.Null(result.Tasks.Single().LastExecution!.StartedAt);
        Assert.Null(result.Tasks.Single().LastExecution!.DurationMs);
        Assert.All(result.Occurrences, x => Assert.Null(x.EstimatedEnd));
    }

    [Fact]
    public void LastOccurrenceCanHaveEstimatedEndBeyondTheForecast()
    {
        var task = Task("a", new TriggerInput("DailyTrigger", TimeSpan.FromHours(9).Ticks)) with
        {
            LastExecution = new(Now.AddHours(-3).UtcDateTime, Now.UtcDateTime, "Completed")
        };
        var result = new ForecastBuilder().Build([task], Now, TimeZoneInfo.Utc, default);
        Assert.True(result.Occurrences.Last().EstimatedEnd > result.RangeEnd);
        Assert.True(result.Occurrences.Last().ProjectedStart < result.RangeEnd);
    }

    [Fact]
    public void RecentRunsMergeRecordedRunsWithTheLastResultNewestFirst()
    {
        var at = Now.UtcDateTime;
        ExecutionInput Run(int hoursAgo, string outcome) => new(at.AddHours(-hoursAgo), at.AddHours(-hoursAgo).AddSeconds(30), outcome);
        var recorded = new[] { Run(2, "Completed"), Run(9, "Failed"), Run(1, "Cancelled"), Run(3, "Completed"), Run(4, "Completed"), Run(5, "Completed") };
        var task = Task("a") with { LastExecution = Run(1, "Cancelled"), RecentRuns = recorded };
        var runs = new ForecastBuilder().Build([task], Now, TimeZoneInfo.Utc, default).Tasks.Single().RecentRuns;
        Assert.Equal(ForecastBuilder.RecentRunLimit, runs.Count);
        Assert.Equal(new[] { "Cancelled", "Completed", "Completed", "Completed", "Completed" }, runs.Select(r => r.Outcome));
        Assert.Equal(30000, runs[0].DurationMs);
        Assert.True(runs.Zip(runs.Skip(1)).All(pair => pair.First.StartedAt > pair.Second.StartedAt));
    }

    [Fact]
    public void RecentRunsFallBackToTheLastResultBeforeAnythingIsRecorded()
    {
        var last = new ExecutionInput(Now.UtcDateTime.AddHours(-1), Now.UtcDateTime, "Completed");
        var task = Task("a") with { LastExecution = last };
        Assert.Single(new ForecastBuilder().Build([task], Now, TimeZoneInfo.Utc, default).Tasks.Single().RecentRuns);
        Assert.Empty(new ForecastBuilder().Build([Task("b")], Now, TimeZoneInfo.Utc, default).Tasks.Single().RecentRuns);
    }

    [Theory]
    [InlineData("DailyTrigger", 36000000000L, null, "Daily at 01:00")]
    [InlineData("WeeklyTrigger", 0L, DayOfWeek.Sunday, "Sundays at 00:00")]
    [InlineData("DailyTrigger", 36050000000L, null, "Daily at 01:00:05")]
    public void CalendarTriggersUseJellyfinsWording(string type, long time, DayOfWeek? day, string expected)
    {
        var response = new ForecastBuilder().Build([Task("a", new TriggerInput(type, time, day, MaxRuntimeTicks: 2 * TimeSpan.TicksPerHour))], Now, TimeZoneInfo.Utc, default);
        Assert.Equal(expected, response.Triggers.Single().Summary);
        Assert.Equal(7200000, response.Triggers.Single().TimeLimitMs);
    }

    [Fact]
    public void StartupTriggersUseJellyfinsWording()
    {
        var response = new ForecastBuilder().Build([Task("a", new TriggerInput("StartupTrigger"))], Now, TimeZoneInfo.Utc, default);
        Assert.Equal("On application startup", response.Triggers.Single().Summary);
        Assert.Equal("eventBased", response.Triggers.Single().ProjectionStatus);
    }

    internal static TaskInput Task(string id, params TriggerInput[] triggers) => new(id, id, "Test", "Idle", null, null, triggers);
}
