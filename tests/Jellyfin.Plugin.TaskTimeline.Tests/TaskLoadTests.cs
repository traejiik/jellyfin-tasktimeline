using Jellyfin.Plugin.TaskTimeline.Jellyfin;
using Jellyfin.Plugin.TaskTimeline.Scheduling;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Jellyfin.Plugin.TaskTimeline.Tests;

public sealed class TaskLoadTests : IDisposable
{
    private static readonly DateTime Start = new(2026, 10, 1, 3, 0, 0, DateTimeKind.Utc);
    private readonly string _folder = Path.Combine(Path.GetTempPath(), "tt-load-" + Guid.NewGuid().ToString("N"));
    private readonly Clock _clock = new(Start);

    private string HistoryPath => Path.Combine(_folder, "history.json");

    public void Dispose()
    {
        if (Directory.Exists(_folder))
        {
            Directory.Delete(_folder, recursive: true);
        }
    }

    [Fact]
    public async Task AQuietWeekDoesNotMakeADailyTaskThatSometimesRunsLongLookLight()
    {
        using var store = Store();
        await RecordDaily(store, 30, day => day == 9 ? TimeSpan.FromMinutes(24) : TimeSpan.FromSeconds(1));

        Assert.DoesNotContain(store.Recent("a"), run => run.EndedAt - run.StartedAt > TimeSpan.FromMinutes(1));
        Assert.Equal(new TaskLoad("sometimes", 30, 1, 1000, 24 * 60000), Load(store));
    }

    [Fact]
    public async Task ATaskIsLightOnlyOnceItHasBeenQuickForLongEnough()
    {
        using var store = Store();
        await RecordDaily(store, 10, _ => TimeSpan.FromSeconds(2));
        Assert.Equal("unknown", Load(store).Weight);
        Assert.Equal("likely", Load(store, "DownloadSubtitles").Weight);

        await RecordDaily(store, 10, _ => TimeSpan.FromSeconds(2));
        Assert.Equal(new TaskLoad("light", 20, 0, 2000, 2000), Load(store));
        Assert.Equal("likely", Load(store, "DownloadSubtitles").Weight);

        await RecordDaily(store, 75, _ => TimeSpan.FromSeconds(2));
        Assert.Equal("light", Load(store, "DownloadSubtitles").Weight);
    }

    [Fact]
    public async Task AnOldLastResultIsNotHistory()
    {
        using var store = Store();
        await store.RecordAsync("a", new(Start.AddDays(-60), Start.AddDays(-60).AddSeconds(1), "Completed"), default);
        Assert.Equal("unknown", Load(store).Weight);
    }

    [Fact]
    public async Task LongRunsAreForgottenAfterNinetyDays()
    {
        using var store = Store();
        await RecordDaily(store, 90, day => day == 0 ? TimeSpan.FromMinutes(5) : TimeSpan.FromSeconds(1));
        Assert.Equal("sometimes", Load(store).Weight);
        await RecordDaily(store, 1, _ => TimeSpan.FromSeconds(1));
        Assert.Equal("light", Load(store).Weight);
    }

    [Fact]
    public async Task MostlyLongRunsAreHeavyAndLongCancelledRunsCount()
    {
        using var store = Store();
        await Record(store, TimeSpan.FromMinutes(20));
        await Record(store, TimeSpan.FromMinutes(40), "Cancelled");
        await Record(store, TimeSpan.FromSeconds(1), "Cancelled");
        await Record(store, TimeSpan.FromSeconds(1), "Failed");
        Assert.Equal(new TaskLoad("heavy", 2, 2, 30 * 60000, 40 * 60000), Load(store));
    }

    [Fact]
    public async Task LengthsSurviveARestartAndTheSameResultCountsOnce()
    {
        var run = new RecordedRun(Start, Start.AddMinutes(3), "Completed");
        using (var store = Store())
        {
            await store.RecordAsync("a", run, default);
            await RecordDaily(store, 7, _ => TimeSpan.FromSeconds(1));
        }

        using var reloaded = Store();
        await reloaded.LoadAsync(default);
        var before = reloaded.Stats("a");
        await reloaded.RecordAsync("a", run, default);
        Assert.Equal(before, reloaded.Stats("a"));
        Assert.Equal((7, 1, 180000L), (before!.Runs, before.LongRuns, before.LongestMs));
        Assert.Null(reloaded.Stats("b"));
    }

    [Fact]
    public async Task AListOnlyFileIsUpgradedAndImpossibleDaysAreDropped()
    {
        Directory.CreateDirectory(_folder);
        await File.WriteAllTextAsync(HistoryPath, """
            {"old":[{"startedAt":"2026-09-30T02:00:00Z","endedAt":"2026-09-30T02:10:00Z","outcome":"Completed"}, null],
             "new":{"recent":null,"observedSince":"2099-01-01T00:00:00Z","countedThrough":"2099-01-01T00:00:00Z","days":[null,
               {"day":"2026-09-29","runs":2,"longRuns":1,"shortMs":500,"longMs":90000,"longestMs":90000},
               {"day":"2026-09-28","runs":1,"longRuns":5,"shortMs":0,"longMs":90000,"longestMs":90000},
               {"day":"2026-09-27","runs":1,"longRuns":0,"shortMs":-5,"longMs":0,"longestMs":0},
               {"day":"2020-01-01","runs":1,"longRuns":1,"shortMs":0,"longMs":90000,"longestMs":90000}]}}
            """);
        using var store = Store();
        await store.LoadAsync(default);
        Assert.Single(store.Recent("old"));
        Assert.Equal((1, 1, 600000L), (store.Stats("old")!.Runs, store.Stats("old")!.LongRuns, store.Stats("old")!.LongestMs));
        Assert.Equal((2, 1, 90000L), (store.Stats("new")!.Runs, store.Stats("new")!.LongRuns, store.Stats("new")!.LongestMs));
        Assert.Equal(Start, store.Stats("new")!.ObservedSince);
    }

    [Fact]
    public void TheForecastUsesTheLongestRunToFindOverlapsButTheLastRunToEstimateTheEnd()
    {
        var now = new DateTimeOffset(Start);
        TaskInput Daily(string id, int minute, RunStats stats) => ForecastBuilderTests.Task(id, new TriggerInput("DailyTrigger", new TimeSpan(5, minute, 0).Ticks)) with
        {
            LastExecution = new(Start.AddDays(-1), Start.AddDays(-1).AddSeconds(1), "Completed"),
            Stats = stats
        };
        var scan = Daily("scan", 0, RunStats.Empty(Start).Add(1000).Add(1000).Add(24 * 60000));
        var other = Daily("other", 10, RunStats.Empty(Start).Add(1000));
        var response = new ForecastBuilder().Build([scan, other], now, TimeZoneInfo.Utc, default);

        Assert.Equal("sometimes", response.Tasks[0].Load.Weight);
        Assert.Equal(response.Occurrences[0].ProjectedStart.AddSeconds(1), response.Occurrences[0].EstimatedEnd);
        Assert.Equal(7, response.Overlaps.Count(x => x.Kind == "possibleDurationOverlap"));
    }

    private RunHistoryStore Store() => new(HistoryPath, NullLogger<RunHistoryStore>.Instance, _clock);

    private TaskLoad Load(RunHistoryStore store, string? key = null) => TaskLoad.From(store.Stats("a")!, key, _clock.Now);

    private async Task RecordDaily(RunHistoryStore store, int days, Func<int, TimeSpan> length)
    {
        for (var day = 0; day < days; day++)
        {
            await Record(store, length(day));
        }
    }

    // Each run starts at the clock's time, which then moves on a day.
    private async Task Record(RunHistoryStore store, TimeSpan length, string outcome = "Completed")
    {
        await store.RecordAsync("a", new(_clock.Now, _clock.Now + length, outcome), default);
        _clock.Now = _clock.Now.AddDays(1);
    }

    private sealed class Clock(DateTime now) : TimeProvider
    {
        public DateTime Now { get; set; } = now;

        public override DateTimeOffset GetUtcNow() => new(Now);
    }
}
