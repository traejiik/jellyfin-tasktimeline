using Jellyfin.Plugin.TaskTimeline.Jellyfin;
using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace Jellyfin.Plugin.TaskTimeline.Tests;

public sealed class RunHistoryTests : IDisposable
{
    private static readonly DateTime At = new(2026, 12, 18, 2, 0, 0, DateTimeKind.Utc);
    private readonly string _folder = Path.Combine(Path.GetTempPath(), "tt-history-" + Guid.NewGuid().ToString("N"));

    private string HistoryPath => Path.Combine(_folder, "history.json");

    public void Dispose()
    {
        if (Directory.Exists(_folder))
        {
            Directory.Delete(_folder, recursive: true);
        }
    }

    private RunHistoryStore Store() => new(HistoryPath, NullLogger<RunHistoryStore>.Instance);

    private static RecordedRun Run(int minutes, string outcome = "Completed") => new(At.AddMinutes(minutes), At.AddMinutes(minutes).AddSeconds(42), outcome);

    [Fact]
    public async Task KeepsTheNewestRunsPerTaskWithoutDuplicates()
    {
        using var store = Store();
        for (var i = 0; i < 7; i++)
        {
            await store.RecordAsync("a", Run(i), default);
        }

        await store.RecordAsync("a", Run(6, "Failed"), default);
        var runs = store.Recent("a");
        Assert.Equal(RunHistoryStore.RunsPerTask, runs.Count);
        Assert.Equal(Run(6, "Failed"), runs[0]);
        Assert.Equal(Run(2), runs[^1]);
        Assert.Empty(store.Recent("b"));
    }

    [Fact]
    public async Task SurvivesARestartAndIgnoresInvalidEntries()
    {
        using (var store = Store())
        {
            await store.RecordAsync("a", Run(1), default);
            await store.RecordAsync("a", Run(2, "Exploded"), default);
            await store.RecordAsync("a", new RecordedRun(At, At.AddMinutes(-1), "Completed"), default);
            await store.RecordAsync("", Run(3), default);
        }

        using var reloaded = Store();
        await reloaded.LoadAsync(default);
        Assert.Equal([Run(1)], reloaded.Recent("a"));
        Assert.Equal(DateTimeKind.Utc, reloaded.Recent("a")[0].StartedAt.Kind);
        Assert.False(File.Exists(HistoryPath + ".tmp"));
    }

    [Fact]
    public async Task AHandEditedFileIsValidatedOnLoad()
    {
        Directory.CreateDirectory(_folder);
        await File.WriteAllTextAsync(HistoryPath, """
            {"a":[{"startedAt":"2026-12-18T02:00:00Z","endedAt":"2026-12-18T02:01:00Z","outcome":"Completed"},
                  {"startedAt":"2026-12-18T02:00:00Z","endedAt":"2026-12-18T02:01:00Z","outcome":"Completed"},
                  {"startedAt":"2026-12-18T03:00:00Z","endedAt":"2026-12-18T02:00:00Z","outcome":"Completed"},
                  {"startedAt":"2026-12-18T04:00:00Z","endedAt":"2026-12-18T04:01:00Z","outcome":"<script>"}],
             "b":null}
            """);
        using var store = Store();
        await store.LoadAsync(default);
        Assert.Single(store.Recent("a"));
        Assert.Empty(store.Recent("b"));
    }

    [Fact]
    public async Task ACorruptFileStartsEmptyAndIsReplacedOnTheNextRun()
    {
        Directory.CreateDirectory(_folder);
        await File.WriteAllTextAsync(HistoryPath, "{not json");
        using var store = Store();
        await store.LoadAsync(default);
        Assert.Empty(store.Recent("a"));
        await store.RecordAsync("a", Run(1), default);
        using var reloaded = Store();
        await reloaded.LoadAsync(default);
        Assert.Single(reloaded.Recent("a"));
    }

    [Fact]
    public async Task TheRecorderStoresJellyfinResultsWithoutErrorText()
    {
        using var store = Store();
        var recorder = new RunHistoryRecorder(null!, store, NullLogger<RunHistoryRecorder>.Instance);
        await recorder.RecordAsync(new TaskResult { Id = "a", Name = "A", Status = TaskCompletionStatus.Failed, StartTimeUtc = At, EndTimeUtc = At.AddSeconds(48), ErrorMessage = "/secret/path failed" });
        await recorder.RecordAsync(null);
        await recorder.RecordAsync(new TaskResult { Id = "", Status = TaskCompletionStatus.Completed, StartTimeUtc = At, EndTimeUtc = At });
        Assert.Equal([new RecordedRun(At, At.AddSeconds(48), "Failed")], store.Recent("a"));
        Assert.DoesNotContain("secret", await File.ReadAllTextAsync(HistoryPath), StringComparison.Ordinal);
    }

    [Fact]
    public void TheSnapshotReaderPassesRecordedRunsThrough()
    {
        var native = new TaskInfo { Id = "a", Name = "A", Category = "Test", State = TaskState.Idle, Triggers = [] };
        var input = TaskSnapshotReader.Map(native, [Run(1, "Cancelled")]);
        Assert.Equal("Cancelled", Assert.Single(input.RecentRuns!).Outcome);
        Assert.Empty(TaskSnapshotReader.Map(native).RecentRuns!);
    }
}
