using Jellyfin.Plugin.TaskTimeline.Scheduling;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.TaskTimeline.Jellyfin;

public sealed class ServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection serviceCollection, IServerApplicationHost applicationHost)
    {
        serviceCollection.AddSingleton<ITaskSnapshotReader, TaskSnapshotReader>();
        serviceCollection.AddSingleton<ForecastBuilder>();
        serviceCollection.AddSingleton<RunHistoryStore>();
        serviceCollection.AddSingleton<IRunHistory>(services => services.GetRequiredService<RunHistoryStore>());
        serviceCollection.AddHostedService<RunHistoryRecorder>();
        // Registered after the recorder, which loads the run history it adds to.
        serviceCollection.AddSingleton<TaskArmingClock>();
        serviceCollection.AddSingleton<ITaskArmingClock>(services => services.GetRequiredService<TaskArmingClock>());
        serviceCollection.AddHostedService(services => services.GetRequiredService<TaskArmingClock>());
    }
}
