// Pure presentation of API data. No scheduling or overlap inference happens here.
const HOUR = 3600000;
const clamp = value => Math.max(0, Math.min(1, value));

export function buildDayAxis(rangeStart, rangeEnd, requestedZone) {
    const start = Date.parse(rangeStart), end = Date.parse(rangeEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 7 * 24 * HOUR) throw new Error('Invalid forecast range');
    let timeZone = requestedZone, warning = null, formatter;
    try { formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }); }
    catch { timeZone = 'UTC'; warning = `Server timezone ${requestedZone} cannot be displayed by this browser. Times are shown in UTC.`; formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }); }
    const key = instant => {
        const parts = Object.fromEntries(formatter.formatToParts(instant).map(p => [p.type, p.value]));
        return `${parts.year}-${parts.month}-${parts.day}`;
    };
    const boundaries = [];
    let previous = Math.floor((start - 36 * HOUR) / HOUR) * HOUR;
    for (let instant = previous + HOUR; instant <= end + 36 * HOUR; instant += HOUR) {
        if (key(previous) !== key(instant)) {
            let low = previous, high = instant;
            const oldKey = key(low);
            while (high - low > 1) {
                const middle = Math.floor((low + high) / 2);
                if (key(middle) === oldKey) low = middle; else high = middle;
            }
            boundaries.push(high);
        }
        previous = instant;
    }
    const days = [];
    for (let i = 0; i < boundaries.length - 1; i++) {
        if (boundaries[i] < end && boundaries[i + 1] > start) days.push({ key: key(boundaries[i]), start: boundaries[i], end: boundaries[i + 1] });
    }
    if (!days.length) throw new Error('Unable to construct forecast calendar');
    const axisStart = days[0].start, axisEnd = days.at(-1).end;
    const position = instant => clamp((instant - axisStart) / (axisEnd - axisStart));
    return { start: axisStart, end: axisEnd, days, timeZone, warning, rangeStart: start, rangeEnd: end,
        rangeLeft: position(start), rangeRight: position(end), now: position(Date.now()) };
}

export function formatDuration(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return 'Unknown';
    if (ms === 0) return '0 s';
    if (ms < 1000) return '<1 s';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds} s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`;
    return `${Math.floor(seconds / 3600)} h${Math.floor(seconds % 3600 / 60) ? ` ${Math.floor(seconds % 3600 / 60)} min` : ''}`;
}

// Recent runs read as a sentence: "Completed in 2 min 34 s", "Failed after 48 s".
export function describeRun(run) {
    const outcome = ['Completed', 'Failed', 'Cancelled', 'Aborted'].includes(run.outcome) ? run.outcome : 'Unknown';
    const took = run.durationMs === null || run.durationMs === undefined ? '' : `${outcome === 'Completed' ? 'in' : 'after'} ${formatDuration(run.durationMs)}`;
    return { outcome, took };
}

// Jellyfin shows a trigger's time limit in hours on a second line.
export function timeLimitText(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const hours = ms / 3600000;
    return hours === 1 ? 'Time limit: 1 hour' : `Time limit: ${Number(hours.toFixed(4))} hours`;
}

// Only sources the calendar cannot place need a caution; projected and event-based triggers speak for themselves.
export function needsCaution(source) { return !['projected', 'estimated', 'eventBased'].includes(source.projectionStatus); }

// Calendar rules are projected; interval timers are estimated from when Jellyfin armed them. Both have dated starts.
export function isDated(source) { return source.projectionStatus === 'projected' || source.projectionStatus === 'estimated'; }

export function explainSource(source) {
    const labels = { projected: 'Projected', estimated: 'Estimated', timingUnknown: 'Timing unknown', eventBased: 'Event-based', disabled: 'Won’t run', unsupported: 'Unsupported rule' };
    const reasons = {
        intervalAnchorUnavailable: 'Task Timeline has not seen when Jellyfin armed this timer, so its next start can’t be estimated. It will after Jellyfin restarts or this task’s triggers are saved.',
        startupEvent: 'Runs when Jellyfin starts. There is no future timestamp to show.',
        taskDisabled: 'The task reports itself disabled, so Jellyfin skips this trigger. Run now still runs it.',
        invalidIntervalRule: 'The interval configuration cannot be interpreted safely.',
        unknownTriggerType: 'This trigger type is not supported for prediction.',
        invalidCalendarRule: 'The calendar configuration cannot be interpreted safely.',
        clockChangeTimingUnknown: 'A server clock change makes this timer deadline depend on when Jellyfin armed it. No precise start is shown.'
    };
    return { label: labels[source.projectionStatus] || 'Unavailable', reason: reasons[source.reasonCode] || (source.projectionStatus === 'projected' ? 'Calculated from the configured calendar rule; execution is not guaranteed.' : 'This source cannot currently be placed on the calendar.') };
}

// One button shows Jellyfin's task state and runs or stops the task.
// Phases: idle (Run now), starting, running (a progress bar; null progress is unreported), stopping, finishing (a run just ended).
export function runButton(state, { pending = null, progress = null, finishing = false } = {}) {
    if (pending === 'start') return { phase: 'starting', action: null, progress: null };
    if (pending === 'stop' || state === 'Cancelling') return { phase: 'stopping', action: null, progress: null };
    if (state === 'Running') return { phase: 'running', action: 'stop', progress: Number.isFinite(progress) ? Math.round(progress) : null };
    if (finishing) return { phase: 'finishing', action: null, progress: null };
    return { phase: 'idle', action: state === 'Idle' ? 'start' : null, progress: null };
}

export function runButtonLabel(button, name) {
    if (button.phase === 'running') return `${name} is running, ${button.progress === null ? 'progress not reported' : `${button.progress}%`}. Stop task`;
    return { idle: `Run ${name} now`, starting: `Starting ${name}`, stopping: `Stopping ${name}`, finishing: `${name} finished` }[button.phase];
}

export function taskCommandError(error, action) {
    const status = error?.status ?? error?.response?.status;
    if (status === 401) return 'Your session has ended. Sign in again to run tasks.';
    if (status === 403) return 'Only administrators can run or stop tasks.';
    if (status === 404) return 'Jellyfin no longer has this task. Refresh the timeline.';
    return action === 'stop'
        ? 'Jellyfin did not stop the task. Try again, and check the server logs if it keeps failing.'
        : 'Jellyfin did not start the task. Try again, and check the server logs if it keeps failing.';
}

export function forecastActivity(status, hasForecast) {
    if (status === 'loading') return hasForecast ? 'Refreshing…' : 'Loading…';
    if (status === 'forbidden') return 'Administrator access required';
    if (status === 'unauthorized') return 'Sign in required';
    return hasForecast ? null : 'Forecast unavailable';
}

export function timelineNotice(forecastStatus, liveStatus, hasForecast) {
    if (forecastStatus === 'forbidden') return 'Administrator access is required to view Task Timeline.';
    if (forecastStatus === 'unauthorized') return 'Your session has expired. Sign in to Jellyfin again.';
    if (forecastStatus === 'stale') return hasForecast ? 'Forecast refresh failed. Showing the previous forecast.' : 'Could not load the forecast. Use Retry to try again.';
    if (liveStatus === 'disconnected') return 'Live updates disconnected. Observed task state is stale.';
    if (liveStatus === 'stale') return 'Observed task refresh failed. Displayed state is stale.';
    if (liveStatus === 'unavailable') return 'Live progress is unavailable on this client. Forecasts remain usable.';
    return null;
}

function offCalendarGroups(offCalendar, noTriggerTasks) {
    const definitions = [
        ['timingUnknown', 'Timing unknown', 'Task Timeline has not seen when Jellyfin armed these interval timers, so their next start cannot be estimated yet.'],
        ['eventBased', 'Event-based', 'These sources run on events such as server startup. There is no known future timestamp to show.'],
        ['disabled', 'Disabled', 'These tasks report themselves disabled, so Jellyfin skips their triggers. Run now still runs them.'],
        ['unsupported', 'Unsupported', 'These rules cannot be projected safely. Select a task for its specific limitation, including clock changes or unsupported trigger types.']
    ];
    const groups = definitions.map(([id, label, description]) => ({ id, label, description, unit: 'sources',
        items: offCalendar.filter(source => (['timingUnknown', 'eventBased', 'disabled'].includes(source.projectionStatus) ? source.projectionStatus : 'unsupported') === id) }));
    groups.push({ id: 'noTriggers', label: 'No triggers', unit: 'tasks', description: 'These tasks have no configured triggers. They are counted separately from undated trigger sources.',
        items: noTriggerTasks.map(task => ({ taskId: task.taskId, task, summary: 'No configured triggers' })) });
    return groups.filter(group => group.items.length > 0);
}

// The server judges how long a task can take from 90 days of runs: a quick last run may only have had nothing to do.
// An overlap is worth a warning when both tasks can run long.
export function canRunLong(task) { return ['sometimes', 'heavy', 'likely'].includes(task?.load?.weight); }

export function describeLoad(load) {
    const usual = formatDuration(load?.usualMs), longest = formatDuration(load?.longestMs);
    const runs = count => `${count} ${count === 1 ? 'run' : 'runs'}`;
    switch (load?.weight) {
        case 'light': return `Always quick: ${longest} at most in ${runs(load.runs)}`;
        case 'sometimes': return `Usually ${usual}, up to ${longest} · over a minute in ${load.longRuns} of ${runs(load.runs)}`;
        case 'heavy': return load.runs === 1 ? `Took ${longest} in its only recorded run` : `Usually ${usual}, up to ${longest}`;
        case 'likely': return 'Can run long when there is something new to process';
        default: return 'Not enough history yet to tell whether it can run long';
    }
}

// The same judgement in a few words, for an overlapping task's card.
export function shortLoad(load) {
    if (load?.weight === 'sometimes') return `up to ${formatDuration(load.longestMs)}`;
    return load?.weight === 'heavy' ? `usually ${formatDuration(load.usualMs)}` : 'can run long';
}

// Why starts shared with other tasks are not flagged.
export function quietReason(task, others) {
    const weight = task.load?.weight;
    if (weight === 'light') return 'Not flagged: this task is always quick.';
    if (!canRunLong(task)) return 'Not flagged: not enough history yet to tell whether this task can run long.';
    const unknown = others.filter(other => other.load?.weight !== 'light').map(other => other.name);
    if (!unknown.length) return 'Not flagged: the others are always quick.';
    return `Not flagged: not enough history yet for ${unknown.length === others.length ? 'them' : listNames(unknown)}.`;
}

export function listNames(names, limit = 4) {
    return names.length > limit ? `${names.slice(0, limit).join(', ')} and ${names.length - limit} more` : names.join(', ');
}

// Starts joined by overlaps count once: ten tasks starting together are one overlap, not 45 pairs.
export function countOverlapGroups(pairs) {
    const parent = new Map();
    const find = id => { while (parent.get(id) !== id) { parent.set(id, parent.get(parent.get(id))); id = parent.get(id); } return id; };
    for (const p of pairs) for (const id of [p.firstOccurrenceId, p.secondOccurrenceId]) if (!parent.has(id)) parent.set(id, id);
    for (const p of pairs) parent.set(find(p.firstOccurrenceId), find(p.secondOccurrenceId));
    return new Set([...parent.keys()].map(find)).size;
}

export function buildTimelineModel(forecast, { now = Date.now(), selectedTaskId, groupBy = 'category', observedTasks = new Map() } = {}) {
    const axis = buildDayAxis(forecast.rangeStart, forecast.rangeEnd, forecast.serverTimeZone);
    const tasks = forecast.tasks.map(task => {
        const observed = observedTasks.get(task.taskId);
        const state = observed?.State ?? task.state;
        const rawProgress = observed ? observed.CurrentProgressPercentage : task.progressPercentage;
        const progressPercentage = state === 'Running' && Number.isFinite(rawProgress) && rawProgress >= 0 && rawProgress <= 100 ? rawProgress : null;
        // Older responses carry only the last result.
        const recentRuns = Array.isArray(task.recentRuns) ? task.recentRuns : task.lastExecution ? [task.lastExecution] : [];
        return { ...task, state, progressPercentage, recentRuns, sources: forecast.triggers.filter(s => s.taskId === task.taskId) };
    });
    const taskMap = new Map(tasks.map(t => [t.taskId, t]));
    const occurrences = forecast.occurrences.map(o => ({ ...o, start: Date.parse(o.projectedStart), end: o.estimatedEnd ? Date.parse(o.estimatedEnd) : null,
        task: taskMap.get(o.taskId) }));
    const occurrenceMap = new Map(occurrences.map(o => [o.occurrenceId, o]));
    const allPairs = forecast.overlaps.map(p => ({ ...p, first: occurrenceMap.get(p.firstOccurrenceId), second: occurrenceMap.get(p.secondOccurrenceId) }));
    // Warnings cover only tasks that can both run long; other shared starts stay visible as starts that merely coincide.
    const pairs = allPairs.filter(p => canRunLong(p.first?.task) && canRunLong(p.second?.task));
    const flagged = new Set(pairs), quietPairs = allPairs.filter(p => p.kind === 'sameStart' && !flagged.has(p));
    const partnerOf = (o, p) => occurrenceMap.get(p.firstOccurrenceId === o.occurrenceId ? p.secondOccurrenceId : p.firstOccurrenceId);
    const involves = o => p => p.firstOccurrenceId === o.occurrenceId || p.secondOccurrenceId === o.occurrenceId;
    for (const o of occurrences) {
        o.overlaps = pairs.filter(involves(o));
        o.partners = o.overlaps.map(p => partnerOf(o, p)).filter(Boolean);
        o.alongside = [...new Set(quietPairs.filter(involves(o)).map(p => partnerOf(o, p)).filter(Boolean))];
    }
    for (const task of tasks) {
        task.occurrences = occurrences.filter(o => o.taskId === task.taskId).sort((a, b) => a.start - b.start);
        task.overlaps = pairs.filter(p => p.first?.taskId === task.taskId || p.second?.taskId === task.taskId);
    }
    const compare = (a, b) => (a.occurrences[0]?.start ?? Infinity) - (b.occurrences[0]?.start ?? Infinity) || a.name.localeCompare(b.name);
    const groups = groupBy === 'category'
        ? [...new Set(tasks.map(t => t.category))].sort((a, b) => a.localeCompare(b)).map(label => ({ label, tasks: tasks.filter(t => t.category === label).sort(compare), overlapCount: countOverlapGroups(pairs.filter(p => p.first?.task.category === label || p.second?.task.category === label)) }))
        : [{ label: null, tasks: [...tasks].sort(compare), overlapCount: countOverlapGroups(pairs) }];
    const nextStart = occurrences.filter(o => o.start >= now).sort((a, b) => a.start - b.start)[0] ?? null;
    const offCalendar = forecast.triggers.filter(s => !isDated(s)).map(s => ({ ...s, task: taskMap.get(s.taskId), ...explainSource(s) }));
    const noTriggerTasks = tasks.filter(t => t.sources.length === 0);
    return { axis, tasks, occurrences, pairs, groups, selectedTaskId: taskMap.has(selectedTaskId) ? selectedTaskId : tasks[0]?.taskId ?? null,
        running: tasks.filter(t => t.state === 'Running'), nextStart, nextStarts: nextStart ? occurrences.filter(o => o.start === nextStart.start) : [],
        offCalendar, offCalendarGroups: offCalendarGroups(offCalendar, noTriggerTasks),
        offCalendarSourceCount: forecast.triggers.filter(s => !isDated(s)).length,
        noTriggerTasks, overlapCount: countOverlapGroups(pairs), sharedStartCount: countOverlapGroups(quietPairs), now };
}

const byStart = (a, b) => a.start - b.start || a.occurrenceId.localeCompare(b.occurrenceId);

export function summarizeDays(model) {
    const { axis, occurrences, pairs, now } = model;
    return axis.days.map(day => {
        const inside = instant => instant > day.start && instant < day.end;
        const list = occurrences.filter(o => o.start >= day.start && o.start < day.end).sort(byStart);
        const ids = new Set(list.map(o => o.occurrenceId));
        return { key: day.key, start: day.start, end: day.end, occurrences: list,
            overlapCount: countOverlapGroups(pairs.filter(p => ids.has(p.firstOccurrenceId) || ids.has(p.secondOccurrenceId))),
            from: inside(axis.rangeStart) ? axis.rangeStart : null, until: inside(axis.rangeEnd) ? axis.rangeEnd : null,
            containsNow: now >= day.start && now < day.end };
    });
}

// Week view columns, Monday (0) to Sunday (6). The forecast covers seven days from now, so today's
// weekday also holds next week's starts before now; a column lists its starts by time of day.
export function weekColumns(days) {
    const columns = Array.from({ length: 7 }, (_, weekday) => ({ weekday, days: [], occurrences: [], overlapCount: 0, containsNow: false, openKey: null }));
    const timeOfDay = new Map();
    for (const day of days) {
        const [year, month, date] = day.key.split('-').map(Number);
        const column = columns[(new Date(Date.UTC(year, month - 1, date)).getUTCDay() + 6) % 7];
        column.days.push(day);
        column.containsNow ||= day.containsNow;
        for (const o of day.occurrences) { timeOfDay.set(o, o.start - day.start); column.occurrences.push(o); }
    }
    for (const column of columns) {
        column.occurrences.sort((a, b) => timeOfDay.get(a) - timeOfDay.get(b) || byStart(a, b));
        column.overlapCount = countOverlapGroups([...new Set(column.occurrences.flatMap(o => o.overlaps))]);
        column.openKey = (column.days.find(d => d.occurrences.length) ?? column.days[0])?.key ?? null;
    }
    return columns;
}

export function defaultDayKey(days, now) {
    return (days.find(day => day.occurrences.some(o => o.start >= now)) ?? days[0])?.key ?? null;
}

export function resolveSelection(model, { taskId, start } = {}) {
    const task = model.tasks.find(t => t.taskId === taskId);
    if (!task) {
        if (model.nextStart) return { taskId: model.nextStart.taskId, occurrenceId: model.nextStart.occurrenceId };
        return { taskId: model.tasks[0]?.taskId ?? null, occurrenceId: null };
    }
    if (start === null || start === undefined) return { taskId, occurrenceId: null };
    const match = task.occurrences.find(o => o.start === start) ?? task.occurrences.find(o => o.start >= model.now) ?? task.occurrences[0];
    return { taskId, occurrenceId: match?.occurrenceId ?? null };
}

// Day view geometry. Pixels are derived as ms * hourPx / HOUR so whole minutes stay exact.
export function buildDayTimeline(day, { rangeStart, rangeEnd, now, hourPx = 96, minBlockPx = 36, gapPx = 4, tallPx = 56 } = {}) {
    const px = ms => ms * hourPx / HOUR;
    const minMs = minBlockPx * HOUR / hourPx;
    const hourCount = Math.round((day.end - day.start) / HOUR);
    const extents = day.occurrences.map(o => {
        const reach = o.start + Math.max(minMs, (o.end ?? o.start) - o.start);
        return { o, from: o.start, to: Math.min(day.end, reach) };
    });
    const kindOf = h => {
        const a = day.start + h * HOUR, b = Math.min(day.end, a + HOUR);
        if (extents.some(x => x.from < b && x.to > a)) return 'busy';
        return b <= rangeStart || a >= rangeEnd ? 'outside' : 'quiet';
    };
    const segments = [];
    for (let h = 0; h < hourCount;) {
        const kind = kindOf(h);
        let last = h;
        while (last + 1 < hourCount && kindOf(last + 1) === kind) last++;
        const start = day.start + h * HOUR, end = Math.min(day.end, day.start + (last + 1) * HOUR), hours = last - h + 1;
        const segment = { kind, start, end, hours, containsNow: now >= start && now < end };
        if (kind === 'busy') Object.assign(segment, busyLayout(segment, extents, { px, hourPx, minBlockPx, gapPx, tallPx, now, dayEnd: day.end }));
        segments.push(segment);
        h = last + 1;
    }
    return segments;
}

function busyLayout(segment, extents, { px, hourPx, minBlockPx, gapPx, tallPx, now, dayEnd }) {
    const height = segment.hours * hourPx;
    const events = extents.filter(x => x.from >= segment.start && x.from < segment.end).map(({ o }) => {
        const top = px(o.start - segment.start);
        const full = Math.max(minBlockPx, px((o.end ?? o.start) - o.start));
        const shown = Math.min(full, height - top);
        // Only a real estimated end after midnight continues; the drawn minimum and unknown durations never do.
        return { occurrence: o, top, height: shown, tall: shown >= tallPx, continues: o.end !== null && o.end > dayEnd };
    }).sort((a, b) => a.top - b.top || a.occurrence.occurrenceId.localeCompare(b.occurrence.occurrenceId));
    const bottoms = [];
    for (const event of events) {
        let column = bottoms.findIndex(bottom => bottom + gapPx <= event.top);
        if (column < 0) column = bottoms.length;
        bottoms[column] = event.top + event.height;
        event.column = column;
    }
    const columns = Math.max(1, bottoms.length);
    const touches = (a, b) => b.top < a.top + a.height && a.top < b.top + b.height;
    for (const event of events) {
        event.columns = columns; event.span = 1;
        for (let k = event.column + 1; k < columns && !events.some(other => other.column === k && touches(event, other)); k++) event.span++;
    }
    return { height, events,
        hourMarks: Array.from({ length: segment.hours }, (_, i) => ({ instant: segment.start + i * HOUR, top: i * hourPx })),
        nowTop: segment.containsNow ? px(now - segment.start) : null };
}

export function filterOccurrences(occurrences, { category = null, overlapsOnly = false } = {}) {
    return occurrences.filter(o => (category === null || o.task?.category === category) && (!overlapsOnly || o.partners.length > 0));
}

// One outlined span from the first to the last lit row; rows between stay unlit.
export function highlightBlocks(occurrences, litIds) {
    const lit = o => litIds.has(o.occurrenceId);
    const first = occurrences.findIndex(lit), last = occurrences.findLastIndex(lit);
    const block = (rows, highlighted) => ({ highlighted, rows: rows.map(occurrence => ({ occurrence, lit: highlighted && lit(occurrence) })) });
    const blocks = first < 0 ? [block(occurrences, false)]
        : [block(occurrences.slice(0, first), false), block(occurrences.slice(first, last + 1), true), block(occurrences.slice(last + 1), false)];
    return blocks.filter(b => b.rows.length);
}

// The clicked start plus those of its API partners that start on the same day's list.
export function highlightIds(occurrence, dayOccurrences) {
    const onDay = new Set(dayOccurrences.map(o => o.occurrenceId));
    return new Set([occurrence.occurrenceId, ...occurrence.partners.map(p => p.occurrenceId).filter(id => onDay.has(id))]);
}
