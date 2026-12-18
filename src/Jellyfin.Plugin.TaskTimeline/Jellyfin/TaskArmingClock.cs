using MediaBrowser.Common.Configuration;
using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TaskTimeline.Jellyfin;

public interface ITaskArmingClock
{
    /// <summary>When Jellyfin armed every task's triggers at startup, or null if Task Timeline did not see it.</summary>
    DateTime? StartupArmedAt { get; }

    /// <summary>When the task's triggers were last saved, which re-arms them, or null if they never were.</summary>
    DateTime? TriggersSavedAt(string taskId);
}

/// <summary>
/// Observes when Jellyfin arms scheduled task triggers. Plugins' hosted services start before Jellyfin
/// adds and arms its tasks, so the moment the task list fills is the startup arming time. Saving a
/// task's triggers writes its trigger file and re-arms them, so that file's modified time marks an edit.
/// </summary>
public sealed class TaskArmingClock(ITaskManager taskManager, IApplicationPaths paths, RunHistoryStore history, ILogger<TaskArmingClock> logger) : IHostedService, ITaskArmingClock, IDisposable
{
    private static readonly TimeSpan PollInterval = TimeSpan.FromMilliseconds(50);
    private static readonly TimeSpan GiveUpAfter = TimeSpan.FromMinutes(15);
    private readonly CancellationTokenSource _stopping = new();
    private Task? _watch;
    private long _startupArmedTicks;

    public DateTime? StartupArmedAt
    {
        get
        {
            var ticks = Interlocked.Read(ref _startupArmedTicks);
            return ticks == 0 ? null : new DateTime(ticks, DateTimeKind.Utc);
        }
    }

    public DateTime? TriggersSavedAt(string taskId)
    {
        // Jellyfin names the file after the task ID formatted as a hyphenated GUID.
        if (!Guid.TryParseExact(taskId, "N", out var id))
        {
            return null;
        }

        var file = Path.Combine(paths.ConfigurationDirectoryPath, "ScheduledTasks", id.ToString("D") + ".js");
        return File.Exists(file) ? DateTime.SpecifyKind(File.GetLastWriteTimeUtc(file), DateTimeKind.Utc) : null;
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (taskManager.ScheduledTasks.Any())
        {
            logger.LogWarning("Scheduled tasks were armed before Task Timeline started, so interval starts stay unknown until Jellyfin restarts or a task's triggers are saved");
            return Task.CompletedTask;
        }

        _watch = WatchAsync(_stopping.Token);
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        await _stopping.CancelAsync().ConfigureAwait(false);
        if (_watch is not null)
        {
            try
            {
                await _watch.ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
            }
        }
    }

    public void Dispose() => _stopping.Dispose();

    // The result each timer was armed with decides its first wait, so keep it even if the task runs again soon.
    private async Task RecordArmingResultsAsync(CancellationToken cancellationToken)
    {
        foreach (var worker in taskManager.ScheduledTasks.ToArray())
        {
            if (worker.LastExecutionResult is { } result && !string.IsNullOrEmpty(worker.Id))
            {
                var run = new RecordedRun(DateTime.SpecifyKind(result.StartTimeUtc, DateTimeKind.Utc), DateTime.SpecifyKind(result.EndTimeUtc, DateTimeKind.Utc), result.Status.ToString());
                await history.RecordAsync(worker.Id, run, cancellationToken).ConfigureAwait(false);
            }
        }
    }

    private async Task WatchAsync(CancellationToken cancellationToken)
    {
        var giveUp = DateTime.UtcNow + GiveUpAfter;
        while (DateTime.UtcNow < giveUp)
        {
            if (taskManager.ScheduledTasks.Any())
            {
                Interlocked.Exchange(ref _startupArmedTicks, DateTime.UtcNow.Ticks);
                logger.LogInformation("Task Timeline saw Jellyfin arm its scheduled task triggers at {ArmedAt:O}", StartupArmedAt);
                try
                {
                    await RecordArmingResultsAsync(cancellationToken).ConfigureAwait(false);
                }
                catch (Exception exception) when (exception is not OperationCanceledException)
                {
                    logger.LogError(exception, "Task Timeline could not save the results Jellyfin armed its tasks with; interval estimates may assume a task never completed");
                }

                return;
            }

            await Task.Delay(PollInterval, cancellationToken).ConfigureAwait(false);
        }

        logger.LogWarning("Task Timeline did not see Jellyfin arm its scheduled tasks within {Minutes} minutes; interval starts stay unknown", GiveUpAfter.TotalMinutes);
    }
}
