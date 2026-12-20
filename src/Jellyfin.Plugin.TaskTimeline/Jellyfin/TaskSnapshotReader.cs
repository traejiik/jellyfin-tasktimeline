using Jellyfin.Plugin.TaskTimeline.Scheduling;
using MediaBrowser.Model.Tasks;

namespace Jellyfin.Plugin.TaskTimeline.Jellyfin;

public interface ITaskSnapshotReader
{
    IReadOnlyList<TaskInput> Read(CancellationToken cancellationToken);
}

public sealed class TaskSnapshotReader(ITaskManager taskManager, IRunHistory history, ITaskArmingClock arming) : ITaskSnapshotReader
{
    public IReadOnlyList<TaskInput> Read(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var workers = taskManager.ScheduledTasks.ToArray();
        var tasks = new List<TaskInput>(workers.Length);
        foreach (var worker in workers)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var info = ScheduledTaskHelpers.GetTaskInfo(worker);
            // Jellyfin skips every trigger of a task that reports itself disabled (it still runs on request).
            var enabled = worker.ScheduledTask is not IConfigurableScheduledTask { IsEnabled: false };
            tasks.Add(Map(info, history.Recent(info.Id)) with { TriggersArmedAt = ArmedAt(info.Id), Key = info.Key, Stats = history.Stats(info.Id), Enabled = enabled });
        }

        return tasks;
    }

    // Triggers are armed at startup and re-armed when they are saved; the later of the two is the anchor.
    private DateTime? ArmedAt(string taskId)
    {
        var startup = arming.StartupArmedAt;
        var saved = arming.TriggersSavedAt(taskId);
        return startup is null ? null : saved > startup ? saved : startup;
    }

    public static TaskInput Map(TaskInfo task, IReadOnlyList<RecordedRun>? recentRuns = null)
    {
        var result = task.LastExecutionResult;
        return new(task.Id, task.Name, task.Category, task.State.ToString(), task.CurrentProgressPercentage,
            result is null ? null : new(result.StartTimeUtc, result.EndTimeUtc, result.Status.ToString()),
            task.Triggers.Select(t => new TriggerInput(t.Type.ToString(), t.TimeOfDayTicks, t.DayOfWeek, t.IntervalTicks, t.MaxRuntimeTicks)).ToArray(),
            (recentRuns ?? []).Select(run => new ExecutionInput(run.StartedAt, run.EndedAt, run.Outcome)).ToArray());
    }
}
