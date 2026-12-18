using Jellyfin.Plugin.TaskTimeline.Scheduling;
using Xunit;

namespace Jellyfin.Plugin.TaskTimeline.Tests;

// Timings measured on Jellyfin 12.4.0 (Jellytest, 18 December 2026) with a 15-minute interval saved at 02:10:10.666 UTC.
public class IntervalProjectorTests
{
    private static readonly TriggerInput Every15Minutes = new("IntervalTrigger", IntervalTicks: 15 * TimeSpan.TicksPerMinute);
    private static readonly DateTime Saved = Utc("02:10:10.666");
    private static readonly ExecutionInput EarlierRun = new(Utc("01:54:15.487"), Utc("01:54:15.499"), "Completed");

    private static DateTime Utc(string time) => DateTime.SpecifyKind(DateTime.Parse("2026-12-18T" + time), DateTimeKind.Utc);

    private static DateTimeOffset At(string time) => new(Utc(time));

    private static ExecutionInput RunAt(string time) => new(Utc(time), Utc(time).AddMilliseconds(30), "Completed");

    private static IReadOnlyList<DateTime> Starts(TriggerInput trigger, DateTime? armed, ExecutionInput[] runs, string now)
    {
        var projection = IntervalProjector.Project(trigger, armed, runs, At(now), At(now).AddDays(7), default);
        Assert.Equal("estimated", projection.Status);
        return projection.Starts;
    }

    [Fact]
    public void FirstStartIsOneMinuteAndOneIntervalAfterArming()
    {
        Assert.Equal(Utc("02:26:10.666"), Starts(Every15Minutes, Saved, [EarlierRun], "02:11:00")[0]);
    }

    [Fact]
    public void LaterStartsAddTheOneSecondReArmDelayAndOneMinute()
    {
        var starts = Starts(Every15Minutes, Saved, [EarlierRun], "02:11:00");
        Assert.Equal(Utc("02:42:11.666"), starts[1]);
        Assert.Equal(TimeSpan.FromSeconds(961), starts[2] - starts[1]);
    }

    [Fact]
    public void AnObservedFireReAnchorsTheChain()
    {
        // The measured first run started 24 ms late; the second, 02:42:11.700, followed it by 16 min 1.01 s.
        var starts = Starts(Every15Minutes, Saved, [EarlierRun, RunAt("02:26:10.690")], "02:30:00");
        Assert.Equal(Utc("02:42:11.690"), starts[0]);
        Assert.True((Utc("02:42:11.700") - starts[0]).Duration() < TimeSpan.FromMilliseconds(50));
    }

    [Fact]
    public void RunsAwayFromAPredictedFireDoNotMoveIt()
    {
        // A Run now at 02:20 and a startup-trigger run right after arming are not interval fires.
        var starts = Starts(Every15Minutes, Saved, [EarlierRun, RunAt("02:10:13.000"), RunAt("02:20:00.000")], "02:21:00");
        Assert.Equal(Utc("02:26:10.666"), starts[0]);
    }

    [Fact]
    public void AFireThatWaitedBehindARunningTaskStillReArmsOnTime()
    {
        // The fire at 02:26:10.666 was queued and its run started at 02:30; the timer re-armed at the fire.
        var starts = Starts(Every15Minutes, Saved, [EarlierRun, RunAt("02:30:00.000")], "02:31:00");
        Assert.Equal(Utc("02:42:11.666"), starts[0]);
    }

    [Fact]
    public void ATaskThatNeverCompletedWaitsOneHour()
    {
        Assert.Equal(Saved.AddHours(1), Starts(Every15Minutes, Saved, [], "02:11:00")[0]);
    }

    [Fact]
    public void WaitsAreCappedAtSevenDays()
    {
        var fortnightly = new TriggerInput("IntervalTrigger", IntervalTicks: TimeSpan.FromDays(14).Ticks);
        Assert.Equal(Saved.AddDays(7), Starts(fortnightly, Saved, [EarlierRun], "02:11:00")[0]);
    }

    [Fact]
    public void WithoutAnArmingTimeTheStartStaysUnknown()
    {
        var projection = IntervalProjector.Project(Every15Minutes, null, [EarlierRun], At("02:11:00"), At("02:11:00").AddDays(7), default);
        Assert.Equal(("timingUnknown", "intervalAnchorUnavailable"), (projection.Status, projection.ReasonCode));
        Assert.Empty(projection.Starts);
        var invalid = IntervalProjector.Project(new TriggerInput("IntervalTrigger", IntervalTicks: 0), Saved, [], At("02:11:00"), At("02:11:00").AddDays(7), default);
        Assert.Equal("unsupported", invalid.Status);
    }

    [Fact]
    public void ForecastMarksIntervalStartsAsTimerEstimates()
    {
        var task = ForecastBuilderTests.Task("a", Every15Minutes) with { LastExecution = EarlierRun, TriggersArmedAt = Saved };
        var response = new ForecastBuilder().Build([task], At("02:11:00"), TimeZoneInfo.Utc, default);
        Assert.Equal("estimated", response.Triggers.Single().ProjectionStatus);
        Assert.All(response.Occurrences, o => Assert.Equal("intervalTimer", o.StartBasis));
        Assert.Equal(Utc("02:26:10.666"), response.Occurrences[0].ProjectedStart);
        Assert.True(response.Occurrences.Count > 600);
    }

    [Fact]
    public void ADisabledTaskHasNoStartsFromAnyTrigger()
    {
        var daily = new TriggerInput("DailyTrigger", TimeSpan.FromHours(3).Ticks);
        var task = ForecastBuilderTests.Task("a", Every15Minutes, daily, new TriggerInput("StartupTrigger"))
            with
        { LastExecution = EarlierRun, TriggersArmedAt = Saved, Enabled = false };
        var response = new ForecastBuilder().Build([task], At("02:11:00"), TimeZoneInfo.Utc, default);
        Assert.Empty(response.Occurrences);
        Assert.All(response.Triggers, t => Assert.Equal(("disabled", "taskDisabled"), (t.ProjectionStatus, t.ReasonCode)));
        Assert.False(response.Tasks.Single().Enabled);
    }
}
