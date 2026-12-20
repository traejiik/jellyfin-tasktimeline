<h1 align="center">Task Timeline</h1>
<h2 align="center">A Jellyfin Plugin</h2>

<p align="center"><img src="docs/assets/branding/tasktimeline-banner.svg" width="100%" alt="Task Timeline Logo"></p>

## About

Task Timeline shows Jellyfin's scheduled tasks on a calendar in the administration dashboard. It doesn't change schedules: Jellyfin still runs the tasks and owns their triggers.

## Installation

### Requirements

- [Jellyfin 12.4](https://github.com/jellyfin/jellyfin/releases/tag/v12.4) or newer.
- A Jellyfin administrator account.

### From the TJK Plugins repository (recommended)

1. In Jellyfin, open **Dashboard > Plugins > Repositories** and add:

   ```link
   https://raw.githubusercontent.com/traejiik/tjk-plugins/main/jellyfin-manifest.json
   ```

2. Open **Catalogue**, install **Task Timeline** and restart Jellyfin.

### Manual

Download the ZIP from [Releases](https://github.com/traejiik/jellyfin-tasktimeline/releases), extract its four files into `plugins/task-timeline` ([where that is](https://jellyfin.org/docs/general/server/plugins/#manual)) and restart Jellyfin.

## Features

- **Day, Week and Agenda views** of the next seven days, grouped by category or ordered by start time.
- **Forecasts** for daily and weekly triggers, and estimated starts (≈) for interval triggers, with event-based triggers listed apart.
- **Overlaps** between tasks that could get in each other's way, judged by their longest recent runs; short tasks that start together are listed quietly.
- **Live progress** of running tasks, as Jellyfin reports it.
- **Details** for each start: its overlaps, later starts this week, triggers and recent runs.
- **Run now** from a task's details, or stop it while it runs.
- **Follows your theme**, on desktop and phone.

Forecasts are projections, not guarantees.

## Troubleshooting

- **Task Timeline is missing from the dashboard:** check that **Dashboard > Plugins** lists it as active, and restart Jellyfin after installing or updating.
- **A task shows "Timing unknown":** interval starts are estimated from when Jellyfin arms the timer. Task Timeline sees that at server startup and whenever a task's triggers are saved, so restart Jellyfin once after installing it.
- **A task shows "Disabled":** its plugin reports it disabled, so Jellyfin skips its triggers and the calendar shows no starts. Run now still runs it.
- **Something else:** [open an issue](https://github.com/traejiik/jellyfin-tasktimeline/issues) with the Task Timeline and Jellyfin versions, what you expected, and any Task Timeline lines from Jellyfin's log.

## Build

Needs the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0), Python 3.10 or newer and git:

```sh
python3 packaging/release.py local --output artifacts/task-timeline
```

Stop Jellyfin, copy the four files from `artifacts/task-timeline/` into `plugins/task-timeline`, then start it again. A build's version comes from the latest release tag plus the commits since it; mention it when you report a bug.

---

[License (GPL-3.0)](LICENSE.md) · [Nunito font license](docs/assets/branding/OFL-Nunito.txt)
