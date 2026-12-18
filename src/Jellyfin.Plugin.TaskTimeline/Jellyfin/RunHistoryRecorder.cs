using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.TaskTimeline.Jellyfin;

/// <summary>Records each finished scheduled task run into <see cref="RunHistoryStore"/>.</summary>
public sealed class RunHistoryRecorder(ITaskManager taskManager, RunHistoryStore store, ILogger<RunHistoryRecorder> logger) : IHostedService
{
    public async Task StartAsync(CancellationToken cancellationToken)
    {
        await store.LoadAsync(cancellationToken).ConfigureAwait(false);
        taskManager.TaskCompleted += OnTaskCompleted;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        taskManager.TaskCompleted -= OnTaskCompleted;
        return Task.CompletedTask;
    }

    private void OnTaskCompleted(object? sender, TaskCompletionEventArgs e) => _ = RecordAsync(e.Result);

    public async Task RecordAsync(TaskResult? result)
    {
        if (result is null || string.IsNullOrEmpty(result.Id))
        {
            return;
        }

        try
        {
            var run = new RecordedRun(
                DateTime.SpecifyKind(result.StartTimeUtc, DateTimeKind.Utc),
                DateTime.SpecifyKind(result.EndTimeUtc, DateTimeKind.Utc),
                result.Status.ToString());
            await store.RecordAsync(result.Id, run, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            logger.LogError(exception, "Task Timeline could not save the run of task {TaskName} ({TaskId}) to its run history", result.Name, result.Id);
        }
    }
}
