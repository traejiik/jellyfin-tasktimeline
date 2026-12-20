# Architecture

One C# plugin assembly with embedded web assets, no additional runtime service, and no frontend build requirement. The plugin exposes a read-only forecast API; the page's only write actions, Run now and Stop, call Jellyfin's own endpoints. The product page presents Day, Week and Agenda views; the opt-in development diagnostic remains separate.

| Location | Responsibility |
| --- | --- |
| `src/Jellyfin.Plugin.TaskTimeline/Plugin.cs` | Plugin identity and lifecycle |
| `Configuration/` | Plugin configuration |
| `Api/` | Administrator-only forecast endpoint and response contract |
| `Scheduling/` | Occurrence projection and uncertainty |
| `Jellyfin/` | Integration with server task definitions, runtime state and recorded runs |
| `Web/` | Embedded page/styles, view controller, pure presentation model and shared native task monitor |
| `tests/Jellyfin.Plugin.TaskTimeline.Tests/` | Calendar, duration, overlap, adapter and HTTP authorization tests |
| `tests/packaging/` | Release packaging tests |
| `packaging/` | Tag parsing and release asset generation |

Keep internal boundaries simple. Add interfaces and additional assemblies only when a concrete need warrants them. Jellyfin supplies the server assemblies; distribute only the plugin DLL and its installation metadata.

Source versions remain at zero. Release builds receive version properties through MSBuild arguments derived from a stable Git tag; tracked files are not rewritten.

`TaskSnapshotReader` reads the public Jellyfin task API once per request into copied input records. `ForecastBuilder` assembles the response, `CalendarProjector` calculates supported calendar rules, and `OverlapDetector` finds pairs between different tasks. Calculations take explicit time, timezone and cancellation inputs. The HTTP endpoint uses the server timezone and Jellyfin's `RequiresElevation` policy.

`RunHistoryRecorder` listens for Jellyfin's task-completed event and `RunHistoryStore` keeps each task's last five runs (start, end and outcome, no error text) and 90 days of daily run-length totals in `Jellyfin.Plugin.TaskTimeline.RunHistory.json` in Jellyfin's plugin configuration folder, because Jellyfin keeps only the last result. History starts when the plugin is installed; the forecast merges it with Jellyfin's last result. `TaskArmingClock` records when Jellyfin arms its tasks at startup (plugin services start first) and reads each task's trigger file time, which marks a re-arm after its triggers are saved. `IntervalProjector` estimates interval starts the way Jellyfin 12.4's `IntervalTrigger` arms its timer, re-anchoring on recorded runs that start at a predicted fire. `TaskLoad` turns those totals into how long a task can take, because a quick last run may only have had nothing to do: `light` (always quick), `sometimes` (usually quick, has run a minute or more), `heavy` (mostly long), `likely` (no long run seen, but the work grows with the media library, known by task key) or `unknown` (under 14 days or three runs of history). Library tasks need the full 90 days of quick runs to count as light. The page flags an overlap only when both tasks are `sometimes`, `heavy` or `likely`. `OverlapDetector` treats starts under a minute apart as the same start, and lets a start occupy the task's longest run in the window; the estimated end shown still comes from the last run. A task whose `IConfigurableScheduledTask.IsEnabled` is false gets no starts: Jellyfin skips its triggers when they fire. There is no trigger editing, private timer access, or forecast cache. Native live task updates remain separate from the forecast response. The normal page and diagnostic share `task-updates.js`. The task details panel can start or stop a task through Jellyfin's administrator-only `POST`/`DELETE /ScheduledTasks/Running/{id}`; the plugin adds no write endpoint. The diagnostic can still start only its controlled test tasks.

`timeline.html` contains scoped styles and semantic regions. `timeline.js` owns native page lifecycle, authenticated resource loading, rendering and interaction; `timeline-model.js` handles date-axis construction, day and week layout, selection and overlap highlighting, and joins existing API objects. Pure modules have no relative imports: controllers fetch fixed named embedded resources through authenticated native AJAX, import temporary Blob URLs and revoke them. There is no external font or canvas runtime dependency.

Forecast refreshes and native observations have independent freshness states and generation guards. Only task identity persists across responses; response-local occurrence/source IDs do not become saved preferences. The browser does not recalculate scheduling or overlaps.
