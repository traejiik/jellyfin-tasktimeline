// Native plugin controller: imports named embedded resources through authenticated requests.
export function createForecastMonitor(loadForecast, { onForecast, onStatus }) {
    let active = false, generation = 0, request = 0, timer;
    async function refresh() {
        if (!active) return;
        const lifetime = generation, current = ++request;
        onStatus('loading');
        try {
            const response = await loadForecast();
            if (!active || lifetime !== generation || current !== request) return;
            onForecast(response);
            onStatus('ready');
        } catch (error) {
            if (!active || lifetime !== generation || current !== request) return;
            const status = error?.status ?? error?.response?.status;
            if (status === 401 || status === 403) {
                active = false; clearInterval(timer);
                onStatus(status === 403 ? 'forbidden' : 'unauthorized');
            } else onStatus('stale');
        }
    }
    return {
        async start() {
            if (active) return;
            active = true; const opening = ++generation;
            await refresh();
            if (active && opening === generation) timer = setInterval(() => { void refresh(); }, 30000);
        },
        stop() { active = false; generation++; request++; clearInterval(timer); },
        refresh
    };
}

// Run now and Stop use Jellyfin's own administrator-only endpoints; the plugin adds no write API.
export function sendTaskCommand(api, command, taskId) {
    if (command !== 'start' && command !== 'stop') return Promise.reject(new Error(`Unknown task command: ${command}`));
    return api.ajax({ url: api.getUrl(`ScheduledTasks/Running/${encodeURIComponent(taskId)}`), type: command === 'stop' ? 'DELETE' : 'POST' });
}

export function lastRunKey(task) { return task.lastExecution ? String(task.lastExecution.startedAt) : null; }

// A sent command stays pending until Jellyfin reports a different state or a newer last run, or for a short wait.
// A newer last run with no state change is a start too short to observe: the button shows it finishing.
export function settleTaskCommand(entry, task, now) {
    if (entry.sending) return null;
    if (task.state !== entry.from) return { finished: false };
    // A run's result can arrive before its state changes, so a newer last run counts only once the task has stopped.
    if (lastRunKey(task) !== entry.fromRun && task.state !== 'Running' && task.state !== 'Cancelling') return { finished: entry.pending === 'start' };
    return now >= entry.until ? { finished: false } : null;
}

async function loadModule(api, name) {
    const source = await api.ajax({ url: api.getUrl('web/ConfigurationPage', { name }), type: 'GET', dataType: 'text' });
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try { return await import(url); } finally { URL.revokeObjectURL(url); }
}

export default function (view) {
    const root = view.querySelector('[data-timeline]');
    const api = globalThis.ApiClient;
    const q = selector => root.querySelector(selector);
    const state = { forecast: null, model: null, days: [], selection: { taskId: null, start: null }, resolved: { taskId: null, occurrenceId: null }, groupBy: 'category',
        view: matchMedia('(max-width: 720px)').matches ? 'agenda' : 'week', dayKey: null, agendaCategory: null, agendaOverlapsOnly: false, highlight: null, unknownExpanded: false,
        collapsed: new Set(), observedTasks: new Map(), offReason: 'timingUnknown', offCollapsed: false, offScroll: new Map(), commands: new Map(), seen: new Map(), finishing: new Map() };
    let highlightTimer, highlightCount = 0;
    let modules, modulePromise, forecastMonitor, liveMonitor, connectionCleanup, themeObserver, session, shown = false, destroyed = false, lifetime = 0, clockTimer;
    let forecastStatus = 'loading', liveStatus = 'stopped';
    const events = new AbortController();
    const compact = matchMedia('(max-width: 1100px)');
    const drawer = q('[data-detail-drawer]');
    let drawerOpenerKey;

    function node(tag, cls, text) {
        const item = document.createElement(tag);
        if (cls) item.className = cls;
        if (text !== undefined) item.textContent = text;
        return item;
    }
    function button(text, action, id, cls = 'tt-select') {
        const item = node('button', cls, text);
        item.type = 'button'; item.dataset.action = action;
        if (id !== undefined) item.dataset.id = id;
        item.dataset.focusKey = `${action}:${id ?? text}`;
        return item;
    }
    function tag(text, kind = '') { return node('span', `tt-tag ${kind}`, text); }
    function date(instant, options = {}) {
        if (instant === null || instant === undefined) return 'Unknown';
        return new Intl.DateTimeFormat(undefined, { timeZone: state.model?.axis.timeZone || 'UTC', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...options }).format(new Date(instant));
    }
    function duration(value) { return modules.model.formatDuration(value); }
    function setText(selector, text) {
        const element = q(selector);
        if (element && element.textContent !== String(text)) element.textContent = text;
    }
    function message() {
        const hasForecast = Boolean(state.forecast);
        const activity = modules ? modules.model.forecastActivity(forecastStatus, hasForecast)
            : forecastStatus === 'loading' ? (hasForecast ? 'Refreshing…' : 'Loading…') : 'Forecast unavailable';
        setText('[data-generated]', activity || `Updated ${date(state.forecast.generatedAt)}${forecastStatus === 'stale' ? ' · stale' : ''}`);
        q('[data-generated]').title = state.forecast ? `Times follow the server timezone: ${state.forecast.serverTimeZone}` : '';
        const notice = modules ? modules.model.timelineNotice(forecastStatus, liveStatus, hasForecast)
            : forecastStatus === 'stale' ? 'Could not load the forecast. Use Retry to try again.' : null;
        setText('[data-notice]', notice || '');
        q('[data-notice]').hidden = !notice;
        root.dataset.forecastStatus = forecastStatus; root.dataset.liveStatus = liveStatus;
        // Only the label changes, so the button keeps its icon in the Retry state.
        setText('[data-refresh-label]', !state.forecast && forecastStatus === 'stale' ? 'Retry' : 'Refresh timeline');
        q('[data-refresh]').disabled = forecastStatus === 'loading' || ['forbidden', 'unauthorized'].includes(forecastStatus);
    }
    function rebuild() {
        const model = modules.model.buildTimelineModel(state.forecast, { selectedTaskId: state.selection.taskId, groupBy: state.groupBy, observedTasks: state.observedTasks });
        state.model = model;
        state.days = modules.model.summarizeDays(model);
        resolveSelection();
        if (!state.days.some(day => day.key === state.dayKey)) state.dayKey = modules.model.defaultDayKey(state.days, model.now);
        return model;
    }
    // Selection is a task plus a start instant; occurrence IDs are response-local and never kept across refreshes.
    function resolveSelection() {
        state.resolved = modules.model.resolveSelection(state.model, state.selection);
        const occurrence = selectedOccurrence();
        state.selection = { taskId: state.resolved.taskId, start: occurrence ? occurrence.start : null };
    }
    function selectedOccurrence() {
        return state.model?.occurrences.find(o => o.occurrenceId === state.resolved.occurrenceId) ?? null;
    }
    function select(taskId, start, opener) {
        state.selection = { taskId, start }; resolveSelection();
        renderDetail(); updateSelection();
        if (drawer.open) drawer.querySelector('[data-action="close-details"]')?.focus({ preventScroll: true }); else openDetails(opener);
    }
    function renderRunning() {
        const list = q('[data-running]');
        const running = state.model?.running || [];
        const keep = new Set(running.map(t => t.taskId));
        for (const child of [...list.children]) if (!keep.has(child.dataset.taskId)) child.remove();
        for (const task of running) {
            let row = [...list.children].find(child => child.dataset.taskId === task.taskId);
            if (!row) {
                row = node('div', 'tt-running-task'); row.dataset.taskId = task.taskId;
                row.append(button(task.name, 'select', task.taskId));
                const progress = node('progress'); progress.max = 100; progress.setAttribute('aria-label', `${task.name} progress`);
                row.append(progress, node('span', 'tt-mono')); list.append(row);
            }
            const progress = row.querySelector('progress');
            if (task.progressPercentage === null) progress.removeAttribute('value'); else progress.value = task.progressPercentage;
            row.querySelector('span').textContent = task.progressPercentage === null ? 'Running · progress not reported' : `${Math.round(task.progressPercentage)}%`;
        }
        q('[data-running-empty]').hidden = running.length > 0;
    }
    function renderObserved() {
        if (!state.forecast) return;
        rebuild(); renderRunning(); renderCommands();
    }
    function svgIcon(paths) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
        for (const d of paths) { const path = document.createElementNS('http://www.w3.org/2000/svg', 'path'); path.setAttribute('d', d); svg.append(path); }
        return svg;
    }
    function cautionIcon() { return svgIcon(['M12 3.5 2.5 20h19z', 'M12 10v4.5', 'M12 17.5v.01']); }
    // Each outcome differs in shape as well as colour.
    function outcomeIcon(outcome) {
        const marks = { Completed: ['m8 12.5 2.8 2.8L16.5 9.5'], Failed: ['m9 9 6 6', 'm15 9-6 6'], Cancelled: ['M8.5 12h7'], Aborted: ['M12 7.5v5', 'M12 16v.01'] }[outcome] ?? ['M12 16v.01', 'M10 9.5a2 2 0 1 1 2.5 1.9c-.4.2-.5.5-.5.9v.7'];
        const svg = svgIcon(['M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z', ...marks]); svg.classList.add('tt-history-icon');
        return svg;
    }
    function icon(kind) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        const shape = document.createElementNS('http://www.w3.org/2000/svg', kind === 'stop' ? 'rect' : 'path');
        if (kind === 'stop') for (const [k, v] of [['x', 6.5], ['y', 6.5], ['width', 11], ['height', 11], ['rx', 2]]) shape.setAttribute(k, v);
        else shape.setAttribute('d', 'M7 5.5v13l11-6.5z');
        svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.append(shape);
        return svg;
    }
    // One button is the task's state: Run now, a spinner while Jellyfin responds, then a progress bar that can stop the run.
    function commandControl(task) {
        const host = node('div', 'tt-command'); host.dataset.commandTask = task.taskId;
        const control = node('button', 'tt-run'); control.type = 'button'; control.dataset.action = 'task-command'; control.dataset.id = task.taskId;
        control.dataset.focusKey = `task-command:${task.taskId}`;
        const label = node('span', 'tt-run-label'), stop = node('span', 'tt-run-stop'), spin = node('span', 'tt-run-spin');
        label.append(icon('play'), node('span', '', 'Run now')); stop.append(icon('stop'), node('span', '', 'Stop')); spin.append(node('span'));
        for (const part of [node('span', 'tt-run-fill'), label, spin, stop, node('span', 'tt-run-pct')]) { part.setAttribute('aria-hidden', 'true'); control.append(part); }
        const live = node('span', 'tt-run-live'); live.setAttribute('aria-live', 'polite');
        const error = node('p', 'tt-command-error tt-small'); error.setAttribute('role', 'status');
        host.append(control, live, error); fillCommand(host, task);
        return host;
    }
    // Updates in place so a focused button keeps focus; aria-disabled keeps it focusable while unavailable.
    function fillCommand(host, task) {
        const entry = state.commands.get(task.taskId);
        const view = modules.model.runButton(task.state, { pending: entry?.pending ?? null, progress: task.progressPercentage, finishing: state.finishing.has(task.taskId) });
        const control = host.querySelector('button'), error = host.querySelector('.tt-command-error'), live = host.querySelector('.tt-run-live');
        control.dataset.phase = view.phase;
        control.dataset.command = view.action ?? '';
        control.toggleAttribute('data-unreported', view.phase === 'running' && view.progress === null);
        control.setAttribute('aria-disabled', String(!view.action));
        control.setAttribute('aria-label', modules.model.runButtonLabel(view, task.name));
        control.title = view.action === 'start' ? `Ask Jellyfin to run ${task.name} now` : view.action === 'stop' ? `Ask Jellyfin to stop ${task.name}` : '';
        const fill = view.phase === 'running' ? (view.progress ?? 100) : view.phase === 'finishing' ? 100 : 0;
        control.querySelector('.tt-run-fill').style.width = `${fill}%`;
        const pct = view.phase === 'running' ? (view.progress === null ? '—' : `${view.progress}%`) : '';
        if (pct) control.querySelector('.tt-run-pct').textContent = pct;
        const status = { idle: '', starting: 'Starting', running: 'Running', stopping: 'Stopping', finishing: 'Finished' }[view.phase];
        if (live.textContent !== status) live.textContent = status;
        const text = entry?.error ?? '';
        if (error.textContent !== text) error.textContent = text;
        error.hidden = !text;
    }
    function renderCommands() {
        if (!state.model) return;
        const now = Date.now();
        for (const [taskId, until] of state.finishing) if (now >= until) state.finishing.delete(taskId);
        for (const task of state.model.tasks) {
            const before = state.seen.get(task.taskId);
            if ((before === 'Running' || before === 'Cancelling') && task.state === 'Idle') finish(task.taskId, now);
            state.seen.set(task.taskId, task.state);
        }
        for (const [taskId, entry] of state.commands) {
            if (!entry.pending) continue;
            const task = state.model.tasks.find(t => t.taskId === taskId);
            const settled = task ? settleTaskCommand(entry, task, now) : { finished: false };
            if (!settled) continue;
            state.commands.delete(taskId);
            if (settled.finished) finish(taskId, now);
        }
        for (const host of root.querySelectorAll('[data-command-task]')) {
            const task = state.model.tasks.find(t => t.taskId === host.dataset.commandTask);
            if (task) fillCommand(host, task);
        }
    }
    function finish(taskId, now) {
        state.finishing.set(taskId, now + 900);
        void forecastMonitor?.refresh(); // shows the finished run under Recent runs straight away
        const ticket = lifetime;
        setTimeout(() => { if (ticket === lifetime) renderCommands(); }, 950);
    }
    async function runCommand(taskId, command) {
        const task = state.model?.tasks.find(t => t.taskId === taskId);
        if (!task || state.commands.get(taskId)?.pending) return;
        const entry = { pending: command, error: null, sending: true, from: task.state, fromRun: lastRunKey(task), until: 0 };
        state.commands.set(taskId, entry); renderCommands();
        try {
            await sendTaskCommand(api, command, taskId);
            entry.sending = false; entry.until = Date.now() + 10000;
            void forecastMonitor?.refresh();
        } catch (error) {
            state.commands.set(taskId, { pending: null, error: modules.model.taskCommandError(error, command) });
        }
        renderCommands();
    }
    function tick() {
        if (!state.model) return;
        const now = Date.now();
        const upcoming = state.model.occurrences.filter(o => o.start >= now).sort((a, b) => a.start - b.start);
        const first = upcoming[0];
        setText('[data-next-time]', first ? date(first.start) : 'No dated starts');
        setText('[data-next-wait]', first ? `in ${duration(Math.max(0, first.start - now))}` : 'in this forecast range');
        setText('[data-next-names]', first ? [...new Set(upcoming.filter(o => o.start === first.start).map(o => o.task.name))].join(' · ') : 'Undated triggers remain listed below.');
        renderCommands();
    }
    function plural(count, one, many = `${one}s`) { return `${count} ${count === 1 ? one : many}`; }
    function clock(instant) { return date(instant, { month: undefined, day: undefined }); }
    function weekday(instant, form = 'short') { return date(instant, { weekday: form, month: undefined, day: undefined, hour: undefined, minute: undefined }); }
    function dayNumber(instant) { return date(instant, { month: undefined, hour: undefined, minute: undefined }); }
    function shortDate(instant) { return date(instant, { hour: undefined, minute: undefined }); }
    function longDate(instant) { return date(instant, { weekday: 'long', month: 'long', hour: undefined, minute: undefined }); }
    function hidden(element) { element.setAttribute('aria-hidden', 'true'); return element; }
    function focusKeyOf(o) { return `start:${o.taskId}:${o.start}:${o.task.occurrences.filter(x => x.start === o.start).indexOf(o)}`; }
    function isEstimate(o) { return o.startBasis === 'intervalTimer'; }
    // Interval starts are estimates: marked with ≈ wherever a start time is shown.
    function startTime(o) { return `${isEstimate(o) ? '≈' : ''}${clock(o.start)}`; }
    function startLabel(o) {
        return `${o.task.name}, ${isEstimate(o) ? 'estimated for ' : ''}${weekday(o.start)} ${dayNumber(o.start)} at ${clock(o.start)}, last run ${duration(o.lastRecordedDurationMs)}${o.partners.length ? `, overlaps ${plural(o.partners.length, 'other task')}` : ''}`;
    }
    function startControl(o, cls) {
        const control = button('', 'select-start', o.taskId, isEstimate(o) ? `${cls} tt-estimated` : cls);
        control.dataset.start = String(o.start); control.dataset.occurrenceId = o.occurrenceId; control.dataset.focusKey = focusKeyOf(o);
        control.setAttribute('aria-pressed', String(o.occurrenceId === state.resolved.occurrenceId));
        control.setAttribute('aria-label', startLabel(o));
        return control;
    }
    function taskControl(text, taskId, cls) {
        const control = button(text, 'select', taskId, cls);
        control.setAttribute('aria-pressed', String(!state.resolved.occurrenceId && taskId === state.resolved.taskId));
        return control;
    }
    function taskSummary(task) {
        const projected = task.sources.filter(s => modules.model.isDated(s)).map(s => s.summary);
        const when = task.enabled === false ? 'Disabled' : projected.length ? projected.join(', ') : task.sources.length ? 'Start time unknown' : 'No configured triggers';
        return `${when} · last ${duration(task.lastExecution?.durationMs)}`;
    }
    function renderWeek() {
        const host = q('[data-week-content]'), model = state.model, columns = modules.model.weekColumns(state.days);
        host.replaceChildren();
        host.style.setProperty('--tt-days', columns.length);
        const head = node('div', 'tt-week-head');
        head.append(node('div', 'tt-week-corner tt-eyebrow', 'Task · trigger'));
        for (const column of columns) {
            const openDay = column.days.find(d => d.key === column.openKey);
            const name = weekday(column.days[0]?.start ?? Date.UTC(2024, 0, 1 + column.weekday, 12));
            const heading = button('', 'open-day', column.openKey ?? '', `tt-week-day${column.containsNow ? ' tt-today' : ''}`);
            if (openDay) heading.setAttribute('aria-label', `Open ${longDate(openDay.start)} in Day view`);
            else heading.disabled = true;
            const count = plural(column.occurrences.length, 'start');
            heading.append(node('strong', '', name), node('span', 'tt-mono', column.containsNow ? `Today · ${count}` : count));
            if (column.overlapCount) heading.append(node('span', 'tt-warn-text', plural(column.overlapCount, 'overlap')));
            head.append(heading);
        }
        host.append(head);
        if (!model.tasks.length) host.append(node('p', 'tt-empty', 'No scheduled tasks are available on this server.'));
        for (const group of model.groups) {
            if (group.label !== null) {
                const collapsed = state.collapsed.has(group.label);
                const heading = button('', 'collapse', group.label, 'tt-category');
                heading.setAttribute('aria-expanded', String(!collapsed));
                heading.append(node('span', '', collapsed ? '›' : '⌄'), node('strong', '', group.label || 'Uncategorized'), node('span', 'tt-mono', plural(group.tasks.length, 'task')));
                if (group.overlapCount) heading.append(tag(plural(group.overlapCount, 'overlap'), 'tt-warn'));
                host.append(heading);
                if (collapsed) continue;
            }
            for (const task of group.tasks) {
                const row = node('div', 'tt-week-row');
                const info = node('div', 'tt-week-task');
                info.append(node('strong', '', task.name), node('span', 'tt-mono', taskSummary(task)));
                row.append(info);
                for (const column of columns) {
                    const cell = node('div', `tt-week-cell${column.containsNow ? ' tt-today' : ''}`);
                    const starts = column.occurrences.filter(o => o.taskId === task.taskId);
                    if (!starts.length) cell.append(hidden(node('span', 'tt-none', '–')));
                    // A short interval can start dozens of times a day: show a few and open Day view for the rest.
                    const shown = starts.length > 4 ? starts.slice(0, 3) : starts;
                    for (const o of shown) {
                        const chip = startControl(o, `tt-chip${o.partners.length ? ' tt-chip-hot' : ''}`);
                        if (o.partners.length) chip.append(hidden(node('span', 'tt-mark', '!')));
                        chip.append(node('span', '', startTime(o)));
                        chip.title = `${longDate(o.start)}, ${clock(o.start)}${isEstimate(o) ? ', estimated' : ''}`;
                        cell.append(chip);
                    }
                    if (shown.length < starts.length) {
                        const day = column.days.find(d => starts[3].start >= d.start && starts[3].start < d.end) ?? column.days[0];
                        const more = button(`+${starts.length - shown.length}`, 'open-day', day?.key ?? '', 'tt-chip tt-chip-more');
                        more.dataset.focusKey = `more:${task.taskId}:${column.weekday}`;
                        more.setAttribute('aria-label', `${plural(starts.length - shown.length, 'more start')} for ${task.name}; open Day view`);
                        cell.append(more);
                    }
                    row.append(cell);
                }
                host.append(row);
            }
        }
    }
    // Collapsed, the unknown-timing chips keep to two lines and the second ends in "+N more".
    // Where the row scrolls sideways (narrow screens) every chip shows and the toggle is not needed.
    let unknownWidth = 0;
    function fitUnknown() {
        const row = q('[data-day-unknown]'), more = row.querySelector('[data-action="unknown-toggle"]');
        unknownWidth = row.clientWidth;
        if (!more || row.hidden || !row.getClientRects().length) return;
        const chips = [...row.querySelectorAll('.tt-unknown-chip:not(.tt-unknown-more)')];
        for (const chip of chips) chip.hidden = false;
        more.hidden = true;
        if (getComputedStyle(row).flexWrap === 'nowrap') return;
        const middle = element => element.offsetTop + element.offsetHeight / 2;
        const lines = [];
        for (const chip of chips) if (!lines.some(line => Math.abs(line - middle(chip)) < 8)) lines.push(middle(chip));
        if (lines.length <= 2) return;
        more.hidden = false;
        if (state.unknownExpanded) return;
        const second = lines.sort((a, b) => a - b)[1];
        for (let shown = chips.filter(chip => middle(chip) <= second + 8).length; shown >= 0; shown--) {
            chips.forEach((chip, index) => { chip.hidden = index >= shown; });
            more.textContent = `+${chips.length - shown} more`;
            if (middle(more) <= second + 8) break;
        }
    }
    // A sideways strip fades at an edge only while more of it lies past that edge.
    function edgeFade(strip) {
        const rest = strip.scrollWidth - strip.clientWidth;
        strip.style.setProperty('--tt-fade-start', strip.scrollLeft > 1 ? '32px' : '0px');
        strip.style.setProperty('--tt-fade-end', strip.scrollLeft < rest - 1 ? '32px' : '0px');
    }
    // The day strip is rebuilt on every render: keep its scroll position and keep the chosen day in view.
    let dayPicksScroll = 0;
    function placeDayPicks() {
        const picks = q('.tt-day-picks'), pick = picks?.querySelector('[aria-pressed="true"]');
        if (!picks || !picks.getClientRects().length) return;
        picks.scrollLeft = dayPicksScroll;
        if (pick) {
            const strip = picks.getBoundingClientRect(), chosen = pick.getBoundingClientRect();
            if (chosen.left < strip.left + 32) picks.scrollLeft -= strip.left + 32 - chosen.left;
            else if (chosen.right > strip.right - 32) picks.scrollLeft += chosen.right - strip.right + 32;
        }
        dayPicksScroll = picks.scrollLeft;
        edgeFade(picks);
    }
    function renderDay() {
        const model = state.model, axis = model.axis, days = state.days;
        const index = Math.max(0, days.findIndex(d => d.key === state.dayKey)), day = days[index];
        const picker = q('[data-day-picker]'); picker.replaceChildren();
        const step = (delta, label, path) => {
            const control = button('', 'day-step', String(delta), 'tt-icon-button tt-day-step');
            control.setAttribute('aria-label', label); control.title = label; control.disabled = !days[index + delta];
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); line.setAttribute('d', path); svg.append(line); control.append(svg);
            return control;
        };
        dayPicksScroll = q('.tt-day-picks')?.scrollLeft ?? dayPicksScroll;
        const picks = node('div', 'tt-day-picks tt-fade');
        picks.addEventListener('scroll', () => edgeFade(picks), { passive: true });
        for (const d of days) {
            const pick = button('', 'pick-day', d.key, 'tt-day-pick');
            pick.setAttribute('aria-pressed', String(d.key === day.key));
            pick.setAttribute('aria-label', `${longDate(d.start)}, ${plural(d.occurrences.length, 'projected start')}${d.overlapCount ? `, ${plural(d.overlapCount, 'overlap')}` : ''}`);
            const top = node('span'); top.append(node('span', 'tt-muted', weekday(d.start)), document.createTextNode(` ${dayNumber(d.start)}`));
            pick.append(top, node('small', '', plural(d.occurrences.length, 'start')));
            if (d.overlapCount) pick.append(hidden(node('span', 'tt-dot')));
            picks.append(pick);
        }
        picker.append(step(-1, 'Previous day', 'm15 6-6 6 6 6'), picks, step(1, 'Next day', 'm9 6 6 6-6 6'));
        const head = q('[data-day-head]'), titles = node('div');
        const partial = day.from !== null ? ` · from ${clock(day.from)}` : day.until !== null ? ` · until ${clock(day.until)}` : '';
        titles.append(node('h2', '', longDate(day.start)), node('p', 'tt-muted tt-small', `${plural(day.occurrences.length, 'projected start')} · ${plural(day.overlapCount, 'overlap')}${partial}`));
        head.replaceChildren(titles);
        const unknown = q('[data-day-unknown]'); unknown.replaceChildren();
        unknown.hidden = !model.offCalendar.length;
        if (model.offCalendar.length) unknown.append(node('span', '', 'May also run, time unknown:'));
        for (const source of model.offCalendar) {
            const chip = taskControl(`${source.task?.name ?? 'Unknown task'} · ${source.summary}`, source.taskId, 'tt-unknown-chip');
            chip.dataset.focusKey = `unknown:${source.taskId}:${source.summary}`;
            unknown.append(chip);
        }
        if (model.offCalendar.length) {
            const more = button(state.unknownExpanded ? 'Show fewer' : 'More', 'unknown-toggle', undefined, 'tt-unknown-chip tt-unknown-more');
            more.dataset.focusKey = 'unknown-toggle';
            more.setAttribute('aria-expanded', String(Boolean(state.unknownExpanded)));
            unknown.append(more);
        }
        const body = q('[data-day-content]'); body.replaceChildren();
        const segments = modules.model.buildDayTimeline(day, { rangeStart: axis.rangeStart, rangeEnd: axis.rangeEnd, now: Date.now() });
        for (const segment of segments) body.append(segment.kind === 'busy' ? busyGrid(segment) : foldedBand(segment));
    }
    function foldedBand(segment) {
        const row = node('div', `tt-band tt-band-${segment.kind}`), box = node('div', 'tt-band-box');
        box.append(node('span', 'tt-mono', `${clock(segment.start)} – ${clock(segment.end)}`),
            node('span', '', segment.kind === 'outside' ? 'Outside the forecast range' : `No projected starts · ${plural(segment.hours, 'hour')}`));
        if (segment.containsNow) box.append(node('span', 'tt-now-pill', `Now ${clock(Date.now())}`));
        row.append(hidden(node('div', 'tt-gutter', clock(segment.start))), box);
        return row;
    }
    function busyGrid(segment) {
        const row = node('div', 'tt-busy'), gutter = hidden(node('div', 'tt-gutter')), area = node('div', 'tt-busy-area');
        // A run clipped at the day's end keeps a readable minimum; the grid grows below midnight rather than hiding it.
        const drawn = event => Math.max(event.height, 36);
        row.style.height = `${Math.max(segment.height, ...segment.events.map(event => event.top + drawn(event)))}px`;
        for (const mark of segment.hourMarks) {
            const label = node('span', '', clock(mark.instant)); label.style.top = `${Math.max(0, mark.top - 6)}px`; gutter.append(label);
            const line = hidden(node('span', 'tt-hour-line')); line.style.top = `${mark.top}px`; area.append(line);
        }
        if (segment.nowTop !== null) { const now = hidden(node('span', 'tt-now-line')); now.style.top = `${segment.nowTop}px`; area.append(now); }
        for (const event of segment.events) {
            const o = event.occurrence, hot = o.partners.length > 0;
            const block = startControl(o, `tt-block${hot ? ' tt-block-hot' : ''}${event.tall ? ' tt-tall' : ''}`);
            Object.assign(block.style, { top: `${event.top + 2}px`, height: `${drawn(event) - 4}px`,
                left: `calc(${event.column} * 100% / ${event.columns} + 6px)`, width: `calc(${event.span} * 100% / ${event.columns} - 8px)` });
            const meta = `${o.end !== null ? `${startTime(o)}–${clock(o.end)} · last ${duration(o.lastRecordedDurationMs)}` : `${clock(o.start)} · duration unknown`}${event.continues ? ' · continues' : ''}`;
            if (event.tall) {
                block.append(node('strong', '', o.task.name), node('span', 'tt-mono', meta));
                if (hot) block.append(node('span', 'tt-warn-text', `! Overlaps ${plural(o.partners.length, 'task')}`));
            } else {
                const line = node('span', 'tt-block-line');
                line.append(node('span', 'tt-mono', `${hot ? '! ' : ''}${startTime(o)}`), node('strong', '', o.task.name));
                block.append(line);
            }
            area.append(block);
        }
        row.append(gutter, area);
        return row;
    }
    function renderAgendaFilters() {
        const host = q('[data-agenda-filters]'); host.replaceChildren();
        const categories = [...new Set(state.model.tasks.map(t => t.category))].sort((a, b) => a.localeCompare(b));
        if (state.agendaCategory !== null && !categories.includes(state.agendaCategory)) state.agendaCategory = null;
        for (const category of [null, ...categories]) {
            const pill = button(category === null ? 'All' : category || 'Uncategorized', 'agenda-filter', category === null ? undefined : category, 'tt-pill');
            pill.setAttribute('aria-pressed', String(state.agendaCategory === category));
            host.append(pill);
        }
        const overlaps = button('', 'agenda-overlaps', undefined, 'tt-pill tt-pill-warn');
        overlaps.dataset.focusKey = 'agenda-overlaps';
        overlaps.append(hidden(node('span', 'tt-warn-dot', '!')), document.createTextNode('Overlaps only'));
        overlaps.setAttribute('aria-pressed', String(state.agendaOverlapsOnly));
        host.append(overlaps);
    }
    function renderAgenda() {
        renderAgendaFilters();
        const host = q('[data-agenda-content]'), model = state.model; host.replaceChildren();
        const head = hidden(node('div', 'tt-agenda-head'));
        for (const label of ['Day', 'Time', 'Task', 'Category', 'Last run', 'Overlaps']) head.append(node('span', '', label));
        host.append(head);
        const filters = { category: state.agendaCategory, overlapsOnly: state.agendaOverlapsOnly };
        const lit = state.highlight?.ids ?? new Set(), phase = (state.highlight?.n ?? 0) % 2;
        for (const day of state.days) {
            const list = modules.model.filterOccurrences(day.occurrences, filters);
            const section = node('section', 'tt-agenda-day'); section.setAttribute('aria-label', longDate(day.start));
            const when = node('div', 'tt-agenda-when'), inner = node('div', 'tt-agenda-when-inner');
            const partial = day.from !== null ? `, from ${clock(day.from)}` : day.until !== null ? ` · until ${clock(day.until)}` : '';
            inner.append(node('strong', '', weekday(day.start, 'long')), node('span', '', `${shortDate(day.start)}${day.containsNow ? ' · today' : ''}${partial}`),
                node('span', 'tt-mono', `${plural(list.length, 'start')}${list.length !== day.occurrences.length ? ` of ${day.occurrences.length}` : ''}`));
            if (day.overlapCount) inner.append(node('span', 'tt-warn-text', plural(day.overlapCount, 'overlap')));
            when.append(inner);
            const entries = node('div', 'tt-agenda-entries');
            if (day.containsNow) {
                const now = node('div', 'tt-agenda-now'), next = model.nextStart;
                now.append(node('span', 'tt-mono', `${clock(Date.now())} now`), hidden(node('i')),
                    node('span', '', next ? `next start in ${duration(Math.max(0, next.start - Date.now()))}` : 'no later starts in this range'));
                entries.append(now);
            }
            if (!list.length) entries.append(node('p', 'tt-agenda-empty', day.occurrences.length ? 'No starts match the filter on this day.' : 'No dated starts in this part of the range.'));
            for (const block of modules.model.highlightBlocks(list, lit)) {
                const wrap = node('div', block.highlighted ? `tt-flash tt-flash-${phase}` : '');
                for (const row of block.rows) wrap.append(agendaRow(row.occurrence, row.lit ? `tt-lit tt-lit-${phase}` : ''));
                entries.append(wrap);
            }
            section.append(when, entries); host.append(section);
        }
    }
    function agendaRow(o, extra) {
        const row = node('div', `tt-agenda-row ${extra}`.trim()), select = startControl(o, 'tt-agenda-select');
        for (const [col, text] of [['time', startTime(o)], ['name', o.task.name], ['category', o.task.category], ['last', duration(o.lastRecordedDurationMs)]]) {
            const cell = node('span', '', text); cell.dataset.col = col; select.append(cell);
        }
        const overlap = node('span'); overlap.dataset.col = 'overlaps';
        if (o.partners.length) {
            const count = button('', 'highlight', o.occurrenceId, 'tt-count');
            count.dataset.focusKey = `count:${focusKeyOf(o)}`; count.title = 'Highlight the overlapping tasks';
            count.setAttribute('aria-label', `Highlight the ${plural(o.partners.length, 'task')} overlapping ${o.task.name} at ${clock(o.start)}`);
            const chip = hidden(node('span', 'tt-count-chip'));
            chip.append(node('span', 'tt-mark', '!'), node('span', '', String(o.partners.length)));
            count.append(chip); overlap.append(count);
        } else {
            const none = node('span', 'tt-none', '–'); none.setAttribute('aria-label', 'No overlap'); overlap.append(none);
        }
        row.append(select, overlap);
        return row;
    }
    function startHighlight(id) {
        const o = state.model.occurrences.find(x => x.occurrenceId === id);
        if (!o) return;
        clearTimeout(highlightTimer);
        const day = state.days.find(d => d.occurrences.includes(o));
        state.highlight = { ids: modules.model.highlightIds(o, day ? day.occurrences : [o]), n: ++highlightCount };
        render();
        highlightTimer = setTimeout(() => { state.highlight = null; if (state.model) render(); }, 2600);
    }
    function saveOffScroll() {
        const host = q('[data-off-calendar]');
        if (!state.offCollapsed && host.dataset.reason) state.offScroll.set(host.dataset.reason, host.scrollTop);
    }
    function applyOffCollapse() {
        q('[data-off-contents]').hidden = state.offCollapsed;
        const control = q('[data-action="off-toggle"]');
        control.setAttribute('aria-expanded', String(!state.offCollapsed));
        const label = `${state.offCollapsed ? 'Expand' : 'Collapse'} not on the calendar`;
        control.setAttribute('aria-label', label); control.title = label;
        if (!state.offCollapsed) q('[data-off-calendar]').scrollTop = state.offScroll.get(state.offReason) || 0;
    }
    function renderOffCalendar() {
        saveOffScroll();
        const model = state.model, groups = model.offCalendarGroups;
        if (!groups.some(group => group.id === state.offReason)) state.offReason = groups[0]?.id ?? null;
        const selected = groups.find(group => group.id === state.offReason);
        const tabs = q('[data-off-tabs]'), host = q('[data-off-calendar]');
        tabs.replaceChildren(); host.replaceChildren(); host.dataset.reason = state.offReason || '';
        for (const group of groups) {
            const tab = button('', 'off-reason', group.id, 'tt-off-tab');
            tab.id = `tt-off-tab-${group.id}`; tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-selected', String(group.id === state.offReason));
            tab.setAttribute('aria-controls', 'tt-off-list'); tab.tabIndex = group.id === state.offReason ? 0 : -1;
            tab.append(node('span', '', group.label), node('span', 'tt-mono tt-tab-count', group.items.length)); tabs.append(tab);
        }
        tabs.hidden = groups.length === 0;
        setText('[data-off-explanation]', selected?.description || 'No undated sources or tasks without configured triggers in this forecast.');
        if (selected) {
            host.setAttribute('aria-labelledby', `tt-off-tab-${selected.id}`);
            for (const [index, source] of selected.items.entries()) {
                const item = button('', 'select', source.taskId, 'tt-off-item');
                item.dataset.focusKey = `off:${selected.id}:${source.taskId}:${source.summary}:${index}`;
                item.setAttribute('aria-pressed', String(!state.resolved.occurrenceId && source.taskId === state.resolved.taskId));
                const words = node('span', '');
                words.append(node('strong', '', source.task.name), node('span', 'tt-muted', source.summary));
                item.append(words, tag(source.task.category)); host.append(item);
            }
        } else {
            host.removeAttribute('aria-labelledby'); host.setAttribute('aria-label', 'No undated sources');
        }
        applyOffCollapse();
    }
    function renderDetail() {
        renderTaskDetail(q('[data-detail]'), false);
        renderTaskDetail(q('[data-detail-drawer-content]'), true);
    }
    function detailSection(title) { const section = node('section', 'tt-detail-section'); section.append(node('h3', 'tt-eyebrow', title)); return section; }
    function endText(o) {
        if (o.end === null) return 'Unknown';
        if (o.end > state.model.axis.rangeEnd) return `${date(o.end)} · beyond this range`;
        return shortDate(o.end) === shortDate(o.start) ? clock(o.end) : date(o.end);
    }
    function renderTaskDetail(host, inDrawer) {
        host.replaceChildren();
        const task = state.model.tasks.find(t => t.taskId === state.resolved.taskId);
        const head = node('div', 'tt-detail-head'), title = node('h2', '', task ? task.name : 'Task details');
        if (inDrawer) title.id = 'tt-drawer-title';
        head.append(title);
        if (inDrawer) {
            const close = button('', 'close-details', undefined, 'tt-icon-button');
            close.setAttribute('aria-label', 'Close task details'); close.title = 'Close task details';
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); path.setAttribute('d', 'm6 6 12 12M6 18 18 6'); svg.append(path); close.append(svg);
            head.append(close);
        }
        host.append(head);
        if (!task) { host.append(node('p', 'tt-muted', 'Select a task when scheduled task data is available.')); return; }
        const o = selectedOccurrence();
        const badges = node('div', 'tt-tags'); badges.append(tag(task.category));
        if (task.enabled === false) { const off = tag('Disabled', 'tt-warn'); off.title = 'Jellyfin skips this task’s triggers. Run now still runs it.'; badges.append(off); }
        if (o?.partners.length) badges.append(tag(plural(o.partners.length, 'overlap'), 'tt-warn'));
        host.append(badges);
        if (o) {
            const when = node('div', 'tt-when'), start = node('div'), end = node('div');
            start.append(node('span', 'tt-label', isEstimate(o) ? 'Estimated start' : 'Projected start'), node('strong', '', `${isEstimate(o) ? '≈ ' : ''}${date(o.start)}`));
            end.append(node('span', 'tt-label', 'Estimated end'), node('strong', '', endText(o)), node('span', 'tt-caption', 'Based on last run'));
            when.append(start, end); host.append(when, commandControl(task));
            const overlaps = detailSection('Overlapping tasks');
            if (!o.overlaps.length && !o.alongside.length) overlaps.append(node('p', 'tt-muted tt-small', 'No overlap with a task that can run long.'));
            for (const pair of o.overlaps) {
                const partnerId = pair.firstOccurrenceId === o.occurrenceId ? pair.secondOccurrenceId : pair.firstOccurrenceId;
                const partner = state.model.occurrences.find(x => x.occurrenceId === partnerId);
                if (!partner) continue;
                const entry = node('div', 'tt-partner'), words = node('span');
                const pick = button(partner.task.name, 'select-start', partner.taskId, 'tt-select');
                pick.dataset.start = String(partner.start); pick.dataset.occurrenceId = partner.occurrenceId; pick.dataset.focusKey = `partner:${focusKeyOf(partner)}`;
                words.append(pick, node('span', 'tt-muted tt-small', `${pair.kind === 'sameStart' ? 'Same start' : partner.start < o.start ? 'May still be running' : 'May start before this ends'}${partner.task.category !== task.category ? ` · ${partner.task.category}` : ''} · ${modules.model.shortLoad(partner.task.load)}`));
                entry.append(words, node('span', 'tt-mono tt-small', partner.end !== null && clock(partner.end) !== clock(partner.start) ? `${clock(partner.start)}–${clock(partner.end)}` : clock(partner.start)));
                overlaps.append(entry);
            }
            // Shared starts that need no warning are still worth seeing when spreading tasks out.
            if (o.alongside.length) {
                const others = o.alongside.map(x => x.task), note = node('p', 'tt-alongside tt-small');
                note.append(node('span', '', `Starts at the same time as ${modules.model.listNames(others.map(t => t.name))}.`), node('span', 'tt-time-limit', modules.model.quietReason(task, others)));
                overlaps.append(note);
            }
            host.append(overlaps);
            const later = detailSection('Later this week'), next = task.occurrences.filter(x => x.start > o.start).slice(0, 4);
            if (!next.length) later.append(node('p', 'tt-muted tt-small', 'No later starts in this range.'));
            for (const x of next) {
                const line = node('p', 'tt-later');
                line.append(node('span', '', `${weekday(x.start)} ${dayNumber(x.start)}`), node('span', '', `${clock(x.start)}${x.partners.length ? ' · overlap' : ''}`));
                later.append(line);
            }
            host.append(later);
        } else host.append(node('p', 'tt-muted', task.occurrences.length ? 'Select a start in the calendar to see its timing.' : 'No dated start in this range.'), commandControl(task));
        const sources = detailSection('Triggers');
        if (!task.sources.length) sources.append(node('p', 'tt-muted', 'No configured triggers.'));
        for (const source of task.sources) {
            const copy = modules.model.explainSource(source), entry = node('div', 'tt-detail-entry');
            entry.append(node('strong', '', source.summary));
            if (source.projectionStatus === 'estimated') entry.append(node('span', 'tt-time-limit', 'Estimated from when Jellyfin last armed this timer'));
            const limit = modules.model.timeLimitText(source.timeLimitMs);
            if (limit) entry.append(node('span', 'tt-time-limit', limit));
            if (modules.model.needsCaution(source)) {
                const caution = node('p', 'tt-caution tt-small'), words = node('span');
                words.append(node('strong', '', `${copy.label}.`), document.createTextNode(` ${copy.reason}`));
                caution.append(cautionIcon(), words); entry.append(caution);
            }
            sources.append(entry);
        }
        host.append(sources);
        const last = detailSection('Recent runs'), load = node('p', 'tt-time-limit', modules.model.describeLoad(task.load));
        load.title = 'Judged from the last 90 days of recorded runs'; last.append(load);
        if (!task.recentRuns.length) last.append(node('p', 'tt-muted tt-small', 'No recorded runs yet.'));
        else {
            const list = node('ol', 'tt-history');
            for (const run of task.recentRuns) {
                const { outcome, took } = modules.model.describeRun(run), item = node('li', `tt-history-item tt-outcome-${outcome.toLowerCase()}`), words = node('span', 'tt-history-words');
                words.append(node('strong', '', outcome)); if (took) words.append(node('span', 'tt-muted', took));
                item.append(outcomeIcon(outcome), words, node('span', 'tt-muted tt-history-when', run.startedAt ? date(run.startedAt) : 'Unknown'));
                list.append(item);
            }
            last.append(list);
        }
        if (task.occurrences.some((x, index, all) => all.some((y, other) => other !== index && y.start === x.start))) last.append(node('p', 'tt-muted tt-small', 'Coincident sources remain separate. Jellyfin may queue a repeat; one execution is not guaranteed.'));
        host.append(last);
    }
    let renderedDayKey = null;
    function render() {
        const active = root.contains(document.activeElement) ? document.activeElement?.dataset.focusKey : null;
        const scrolls = ['[data-day]', '[data-week]', '[data-agenda]', '[data-day-unknown]', '[data-agenda-filters]'].map(s => [q(s), q(s).scrollTop, q(s).scrollLeft]);
        const model = rebuild();
        q('[data-body]').hidden = false; q('[data-summary]').hidden = false;
        message(); syncTheme();
        q('[data-zone-warning]').hidden = !model.axis.warning; setText('[data-zone-warning]', model.axis.warning || '');
        setText('[data-overlap-count]', model.overlapCount);
        setText('[data-overlap-note]', model.sharedStartCount ? `Between tasks that can run long · ${plural(model.sharedStartCount, 'other shared start')} not flagged` : 'Between tasks that can run long');
        setText('[data-off-count]', model.offCalendarSourceCount);
        renderOffCalendar(); renderDetail(); renderRunning(); tick();
        if (state.view === 'day') renderDay(); else if (state.view === 'agenda') renderAgenda(); else renderWeek();
        // Inactive views keep no controls, so hidden stale buttons can never be focused, selected or counted.
        if (state.view !== 'day') for (const host of ['[data-day-content]', '[data-day-head]', '[data-day-unknown]', '[data-day-picker]']) q(host).replaceChildren();
        if (state.view !== 'week') q('[data-week-content]').replaceChildren();
        if (state.view !== 'agenda') { q('[data-agenda-content]').replaceChildren(); q('[data-agenda-filters]').replaceChildren(); }
        for (const view of ['day', 'week', 'agenda']) q(`[data-${view}-shell]`).hidden = state.view !== view;
        if (state.view === 'day') { fitUnknown(); placeDayPicks(); }
        q('[data-group-controls]').hidden = state.view !== 'week'; q('[data-day-picker]').hidden = state.view !== 'day'; q('[data-agenda-filters]').hidden = state.view !== 'agenda';
        root.querySelectorAll('[data-action="view"]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.id === state.view)));
        root.querySelectorAll('[data-action="group"]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.id === state.groupBy)));
        q('[data-group-select]').value = state.groupBy;
        for (const [element, top, left] of scrolls) { element.scrollTop = top; element.scrollLeft = left; }
        // A newly chosen day starts at its top; a refresh of the same day keeps its place.
        if (state.view === 'day' && state.dayKey !== renderedDayKey) q('[data-day]').scrollTop = 0;
        renderedDayKey = state.dayKey;
        for (const strip of [q('[data-day-unknown]'), q('[data-agenda-filters]')]) edgeFade(strip);
        if (active) {
            const scope = drawer.open ? drawer : root;
            const target = [...scope.querySelectorAll('[data-focus-key]')].find(b => b.dataset.focusKey === active && b.getClientRects().length && !b.disabled)
                ?? (drawer.open ? null : q(state.view === 'day' ? '.tt-day-pick[aria-pressed=true]' : `[data-action="view"][data-id="${state.view}"]`));
            target?.focus({ preventScroll: true });
        }
    }
    async function ensureModules() {
        if (modules) return modules;
        modulePromise ??= Promise.all([loadModule(api, 'taskTimelineModelJs'), loadModule(api, 'taskTimelineTaskUpdatesJs')])
            .then(([model, transport]) => ({ model, transport })).catch(error => { modulePromise = undefined; throw error; });
        modules = await modulePromise;
        return modules;
    }
    async function connectLive(ticket) {
        if (!shown || document.hidden || ticket !== lifetime || liveMonitor) return;
        const socket = api._sdk?.webSocket;
        if (typeof socket?.onStatusChange !== 'function' || typeof api.subscribe !== 'function') { liveStatus = 'unavailable'; message(); return; }
        liveMonitor = modules.transport.createLiveTaskMonitor(api, {
            onStatus(status) { liveStatus = status; message(); },
            onTasks(tasks, source) {
                if (source === 'snapshot') state.observedTasks.clear();
                for (const task of tasks) state.observedTasks.set(task.Id, task);
                renderObserved();
            }
        });
        const monitor = liveMonitor;
        await monitor.start();
        if (!shown || ticket !== lifetime || monitor !== liveMonitor) return;
        connectionCleanup = socket.onStatusChange(status => {
            if (status === 1) { void monitor.reconnect(); void forecastMonitor.refresh(); }
            else monitor.connectionLost();
        });
        if (socket.socketStatus !== 1) monitor.connectionLost();
        window.addEventListener('offline', () => monitor.connectionLost(), { signal: session.signal });
        window.addEventListener('online', () => { void monitor.reconnect(); void forecastMonitor.refresh(); }, { signal: session.signal });
    }
    function stop() {
        lifetime++; session?.abort(); clearInterval(clockTimer); clearTimeout(highlightTimer); state.highlight = null; forecastMonitor?.stop();
        themeObserver?.disconnect();
        connectionCleanup?.(); connectionCleanup = undefined; liveMonitor?.stop(); liveMonitor = undefined;
    }
    function syncTheme() {
        const candidates = [document.querySelector('.backgroundContainer'), document.body, document.documentElement].filter(Boolean);
        const paint = candidates.map(element => getComputedStyle(element));
        const native = paint.find(style => style.backgroundImage !== 'none' || !['rgba(0, 0, 0, 0)', 'transparent'].includes(style.backgroundColor)) || paint[0];
        const solid = paint.find(style => !['rgba(0, 0, 0, 0)', 'transparent'].includes(style.backgroundColor));
        const values = {
            '--tt-header-bg': solid?.backgroundColor || native.getPropertyValue('--jf-palette-background-default').trim() || 'transparent',
            '--tt-header-image': native.backgroundImage,
            '--tt-header-size': native.backgroundSize,
            '--tt-header-position': native.backgroundPosition,
            '--tt-header-repeat': native.backgroundRepeat
        };
        for (const [property, value] of Object.entries(values)) if (root.style.getPropertyValue(property) !== value) root.style.setProperty(property, value);
    }
    async function start() {
        stop();
        if (!shown || document.hidden || destroyed) return;
        state.observedTasks.clear(); state.seen.clear(); state.finishing.clear();
        const ticket = lifetime; session = new AbortController();
        syncTheme();
        themeObserver = new MutationObserver(syncTheme);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
        themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
        const background = document.querySelector('.backgroundContainer');
        if (background) themeObserver.observe(background, { attributes: true, attributeFilter: ['class', 'style'] });
        themeObserver.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href', 'media', 'disabled'] });
        document.head.addEventListener('load', syncTheme, { capture: true, signal: session.signal });
        forecastStatus = 'loading'; message();
        try {
            await ensureModules();
            if (ticket !== lifetime || !shown || destroyed) return;
            forecastMonitor = createForecastMonitor(() => api.ajax({ url: api.getUrl('TaskTimeline/Forecast'), type: 'GET', dataType: 'json' }), {
                onForecast(response) {
                    modules.model.buildTimelineModel(response, state); // validate before replacing a successful forecast
                    state.forecast = response; state.highlight = null; render(); void connectLive(ticket);
                },
                onStatus(status) {
                    forecastStatus = status;
                    if (status === 'forbidden' || status === 'unauthorized') {
                        connectionCleanup?.(); liveMonitor?.stop(); liveMonitor = undefined; session?.abort(); clearInterval(clockTimer);
                        state.forecast = null; state.model = null; state.observedTasks.clear();
                        if (drawer.open) drawer.close(); q('[data-detail]').replaceChildren(); q('[data-detail-drawer-content]').replaceChildren();
                        q('[data-body]').hidden = true; q('[data-summary]').hidden = true;
                        setText('[data-generated]', 'Forecast unavailable');
                    }
                    message();
                }
            });
            await forecastMonitor.start();
            if (ticket !== lifetime || ['forbidden', 'unauthorized'].includes(forecastStatus)) return;
            clockTimer = setInterval(tick, 1000);
        } catch { if (ticket === lifetime) { forecastStatus = 'stale'; message(); } }
    }
    function updateSelection() {
        for (const control of root.querySelectorAll('[data-action="select-start"]')) control.setAttribute('aria-pressed', String(control.dataset.occurrenceId === state.resolved.occurrenceId));
        for (const control of root.querySelectorAll('[data-action="select"]')) control.setAttribute('aria-pressed', String(!state.resolved.occurrenceId && control.dataset.id === state.resolved.taskId));
    }
    function openDetails(opener) {
        if (!compact.matches || drawer.open) return;
        drawerOpenerKey = opener.dataset.focusKey;
        drawer.showModal();
    }
    drawer.addEventListener('close', () => {
        const opener = [...root.querySelectorAll('[data-focus-key]')].find(control => control.dataset.focusKey === drawerOpenerKey && !drawer.contains(control) && control.getClientRects().length);
        (opener || q('[data-action="view"][data-id="week"]'))?.focus({ preventScroll: true });
    }, { signal: events.signal });
    drawer.addEventListener('click', event => { if (event.target === drawer) drawer.close(); }, { signal: events.signal });
    compact.addEventListener('change', event => { if (!event.matches && drawer.open) drawer.close(); }, { signal: events.signal });
    const dayResize = new ResizeObserver(() => {
        if (q('[data-day-unknown]').clientWidth !== unknownWidth) fitUnknown();
        for (const strip of [q('.tt-day-picks'), q('[data-day-unknown]'), q('[data-agenda-filters]')]) if (strip) edgeFade(strip);
    });
    dayResize.observe(q('[data-day-unknown]')); dayResize.observe(q('[data-day-picker]')); dayResize.observe(q('[data-agenda-filters]'));
    for (const strip of [q('[data-day-unknown]'), q('[data-agenda-filters]')]) strip.addEventListener('scroll', () => edgeFade(strip), { passive: true, signal: events.signal });
    events.signal.addEventListener('abort', () => dayResize.disconnect());
    root.addEventListener('click', event => {
        const control = event.target.closest('button[data-action]');
        if (!control || !root.contains(control)) return;
        const action = control.dataset.action, id = control.dataset.id;
        if (action === 'close-details') { drawer.close(); return; }
        if (action === 'refresh') {
            if (!forecastMonitor || forecastStatus === 'stale' && !state.forecast) void start(); else void forecastMonitor.refresh();
            return;
        }
        if (!state.model) return;
        if (action === 'off-toggle') { saveOffScroll(); state.offCollapsed = !state.offCollapsed; applyOffCollapse(); return; }
        if (action === 'off-reason') { state.offReason = id; renderOffCalendar(); q(`[data-off-tabs] [data-id="${id}"]`)?.focus({ preventScroll: true }); return; }
        if (action === 'select-start') { select(id, Number(control.dataset.start), control); return; }
        if (action === 'select') { select(id, null, control); return; }
        if (action === 'highlight') { startHighlight(id); return; }
        if (action === 'task-command') { if (control.dataset.command) void runCommand(id, control.dataset.command); return; }
        if (action === 'view') state.view = id;
        else if (action === 'group') state.groupBy = id;
        else if (action === 'collapse') { if (state.collapsed.has(id)) state.collapsed.delete(id); else state.collapsed.add(id); }
        else if (action === 'open-day' || action === 'pick-day') { state.dayKey = id; if (action === 'open-day') state.view = 'day'; }
        else if (action === 'day-step') { const next = state.days[state.days.findIndex(day => day.key === state.dayKey) + Number(id)]; if (next) state.dayKey = next.key; }
        else if (action === 'agenda-filter') state.agendaCategory = id ?? null;
        else if (action === 'agenda-overlaps') state.agendaOverlapsOnly = !state.agendaOverlapsOnly;
        else if (action === 'unknown-toggle') state.unknownExpanded = !state.unknownExpanded;
        render();
    }, { signal: events.signal });
    q('[data-group-select]').addEventListener('change', event => {
        if (!state.model || !['category', 'time'].includes(event.target.value)) return;
        state.groupBy = event.target.value; render();
    }, { signal: events.signal });
    q('[data-off-tabs]').addEventListener('keydown', event => {
        if (!event.target.closest('[role="tab"]') || !state.model) return;
        const groups = state.model.offCalendarGroups;
        let index = groups.findIndex(group => group.id === state.offReason);
        if (event.key === 'ArrowRight') index = (index + 1) % groups.length;
        else if (event.key === 'ArrowLeft') index = (index - 1 + groups.length) % groups.length;
        else if (event.key === 'Home') index = 0;
        else if (event.key === 'End') index = groups.length - 1;
        else return;
        event.preventDefault(); state.offReason = groups[index].id; renderOffCalendar();
        [...q('[data-off-tabs]').querySelectorAll('[role="tab"]')].find(tab => tab.dataset.id === state.offReason)?.focus();
    }, { signal: events.signal });
    view.addEventListener('viewshow', () => { shown = true; void start(); }, { signal: events.signal });
    view.addEventListener('viewhide', () => { shown = false; if (drawer.open) drawer.close(); stop(); }, { signal: events.signal });
    view.addEventListener('viewdestroy', () => { destroyed = true; shown = false; if (drawer.open) drawer.close(); stop(); events.abort(); }, { signal: events.signal });
    document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else if (shown) void start(); }, { signal: events.signal });
}
