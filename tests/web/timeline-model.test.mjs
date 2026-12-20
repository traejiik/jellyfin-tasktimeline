import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTimelineModel, buildDayAxis, formatDuration, explainSource, timelineNotice, forecastActivity, summarizeDays, defaultDayKey, resolveSelection, buildDayTimeline, filterOccurrences, highlightBlocks, highlightIds, weekColumns, runButton, runButtonLabel, taskCommandError, describeRun, needsCaution, timeLimitText, isDated, countOverlapGroups, canRunLong, describeLoad, shortLoad, quietReason, listNames } from '../../src/Jellyfin.Plugin.TaskTimeline/Web/timeline-model.js';
import { forecastFixture } from './fixtures/forecast.mjs';

test('axis covers partial UTC dates and excludes an exact midnight endpoint', () => {
    const axis = buildDayAxis('2026-11-10T10:00:00Z', '2026-11-17T10:00:00Z', 'Etc/UTC');
    assert.equal(axis.days.length, 8);
    assert.equal(axis.start, Date.parse('2026-11-10T00:00:00Z'));
    assert.equal(axis.end, Date.parse('2026-11-18T00:00:00Z'));
    assert.equal(buildDayAxis('2026-11-10T00:00:00Z', '2026-11-17T00:00:00Z', 'UTC').days.length, 7);
});

test('a 168-hour spring horizon can touch nine server calendar dates', () => {
    const axis = buildDayAxis('2026-03-25T22:30:00Z', '2026-04-01T22:30:00Z', 'Europe/Budapest');
    assert.equal(axis.days.length, 9);
    assert.ok(axis.days.some(d => d.end - d.start === 23 * 3600000));
    assert.equal(axis.days[0].key, '2026-03-25');
});

test('unknown browser timezone IDs use explicit UTC fallback', () => {
    const axis = buildDayAxis('2026-11-10T10:00:00Z', '2026-11-17T10:00:00Z', 'Invalid/Timezone');
    assert.equal(axis.timeZone, 'UTC');
    assert.match(axis.warning, /UTC/);
});

test('joins API pairs and counts mixed-task undated sources rather than tasks', () => {
    const model = buildTimelineModel(forecastFixture(), { now: Date.parse('2026-11-10T10:00:00Z'), selectedTaskId: 'removed', groupBy: 'category' });
    assert.equal(model.offCalendarSourceCount, 2);
    assert.equal(model.overlapCount, 1);
    assert.equal(model.selectedTaskId, 'a');
    assert.equal(model.noTriggerTasks[0].taskId, 'c');
    assert.equal(model.groups.find(g => g.label === 'Library').overlapCount, 1);
    assert.equal(model.groups.find(g => g.label === 'Maintenance').overlapCount, 1);
    assert.equal(model.nextStarts.length, 2);
    assert.equal(model.occurrences[1].estimatedEnd, null);
});

test('native observations remain authoritative over an older forecast', () => {
    const model = buildTimelineModel(forecastFixture(), { now: 0, observedTasks: new Map([['a', { Id: 'a', State: 'Running', CurrentProgressPercentage: 0 }]]) });
    assert.equal(model.tasks[0].state, 'Running');
    assert.equal(model.running[0].progressPercentage, 0);
    assert.equal(model.tasks[1].progressPercentage, null);
});

test('duplicates retain identity and empty or elapsed forecasts do not invent a next start', () => {
    const fixture = forecastFixture();
    fixture.occurrences.push({ ...fixture.occurrences[0], occurrenceId: 'duplicate', sourceId: 'duplicateSource' });
    fixture.triggers.push({ ...fixture.triggers[0], sourceId: 'duplicateSource' });
    const model = buildTimelineModel(fixture, { now: Date.parse('2026-11-11T00:00:00Z') });
    assert.equal(model.occurrences.length, 3);
    assert.equal(new Set(model.occurrences.map(x => x.occurrenceId)).size, 3);
    assert.equal(model.nextStart, null);
    fixture.tasks = []; fixture.triggers = []; fixture.occurrences = []; fixture.overlaps = [];
    assert.equal(buildTimelineModel(fixture).selectedTaskId, null);
});

test('duration and source copy retain zero, unknown and future reason states', () => {
    assert.equal(formatDuration(0), '0 s');
    assert.equal(formatDuration(null), 'Unknown');
    assert.equal(formatDuration(50), '<1 s');
    assert.match(explainSource({ projectionStatus: 'unsupported', reasonCode: 'clockChangeTimingUnknown' }).reason, /clock change/);
    assert.equal(explainSource({ projectionStatus: 'eventBased', reasonCode: 'startupEvent' }).label, 'Event-based');
    assert.ok(explainSource({ projectionStatus: 'unsupported', reasonCode: 'futureCode' }).reason);
});

test('zero-length and unknown bars never cause the browser to invent overlap pairs', () => {
    const fixture = forecastFixture(); fixture.overlaps = [];
    fixture.occurrences[0].estimatedEnd = fixture.occurrences[0].projectedStart;
    fixture.occurrences[0].lastRecordedDurationMs = 0;
    const model = buildTimelineModel(fixture);
    assert.equal(model.overlapCount, 0);
    assert.equal(model.occurrences[0].end, model.occurrences[0].start);
    assert.equal(model.occurrences[1].end, null);
});

test('off-calendar groups retain sources and keep no-trigger tasks separate', () => {
    const fixture = forecastFixture();
    fixture.triggers.push({ ...fixture.triggers[1], sourceId: 'second-interval' });
    fixture.triggers.push({ sourceId: 'unsupported', taskId: 'b', type: 'FutureTrigger', summary: 'Custom rule', projectionStatus: 'unsupported', reasonCode: 'unknownTriggerType' });
    const model = buildTimelineModel(fixture);
    assert.deepEqual(model.offCalendarGroups.map(g => g.id), ['timingUnknown', 'eventBased', 'unsupported', 'noTriggers']);
    assert.equal(model.offCalendarGroups[0].items.length, 2);
    assert.equal(model.offCalendarGroups[0].unit, 'sources');
    assert.equal(model.offCalendarGroups[3].unit, 'tasks');
    assert.equal(model.offCalendarGroups[3].items.length, 1);
    assert.equal(model.offCalendarSourceCount, 4);
    assert.notEqual(model.offCalendarGroups[0].items[0].sourceId, model.offCalendarGroups[0].items[1].sourceId);
});

test('routine health is quiet but failed or disconnected data remains explicit', () => {
    assert.equal(timelineNotice('ready', 'awaiting-live', true), null);
    assert.equal(timelineNotice('ready', 'live', true), null);
    assert.equal(timelineNotice('loading', 'connecting', true), null);
    assert.match(timelineNotice('stale', 'live', true), /previous forecast/i);
    assert.match(timelineNotice('ready', 'disconnected', true), /stale/i);
    assert.match(timelineNotice('ready', 'unavailable', true), /unavailable/i);
    assert.match(timelineNotice('forbidden', 'live', true), /administrator/i);
    assert.equal(forecastActivity('loading', true), 'Refreshing…');
    assert.equal(forecastActivity('loading', false), 'Loading…');
    assert.equal(forecastActivity('ready', true), null);
});

test('occurrences carry their API partners only', () => {
    const model = buildTimelineModel(forecastFixture());
    assert.deepEqual(model.occurrences[0].partners.map(o => o.occurrenceId), ['o1']);
    assert.deepEqual(model.occurrences[1].partners.map(o => o.occurrenceId), ['o0']);
    const empty = forecastFixture(); empty.overlaps = [];
    assert.deepEqual(buildTimelineModel(empty).occurrences[0].partners, []);
});

test('day summaries mark partial days, today and per-day pairs', () => {
    const model = buildTimelineModel(forecastFixture(), { now: Date.parse('2026-11-10T11:00:00Z') });
    const days = summarizeDays(model);
    assert.equal(days.length, 8);
    assert.equal(days[0].from, Date.parse('2026-11-10T10:00:00Z'));
    assert.equal(days[0].until, null);
    assert.equal(days.at(-1).until, Date.parse('2026-11-17T10:00:00Z'));
    assert.equal(days[0].occurrences.length, 2);
    assert.equal(days[0].overlapCount, 1);
    assert.equal(days[1].overlapCount, 0);
    assert.deepEqual(days.map(d => d.containsNow), [true, false, false, false, false, false, false, false]);
});

test('week columns run Monday to Sunday and fold the repeated weekday into today', () => {
    const fixture = forecastFixture();
    fixture.occurrences.push({ occurrenceId: 'o2', taskId: 'a', sourceId: 's0', projectedStart: '2026-11-17T08:00:00Z', startBasis: 'calendarRule', lastRecordedDurationMs: 600000, estimatedEnd: '2026-11-17T08:10:00Z' });
    const model = buildTimelineModel(fixture, { now: Date.parse('2026-11-10T11:00:00Z') });
    const columns = weekColumns(summarizeDays(model));
    assert.deepEqual(columns.map(c => c.weekday), [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(columns.map(c => c.days.length), [1, 2, 1, 1, 1, 1, 1]);
    assert.deepEqual(columns[1].days.map(d => d.key), ['2026-11-10', '2026-11-17']);
    assert.deepEqual(columns.map(c => c.containsNow), [false, true, false, false, false, false, false]);
    assert.deepEqual(columns[1].occurrences.map(o => o.occurrenceId), ['o2', 'o0', 'o1']);
    assert.deepEqual(columns.map(c => c.overlapCount), [0, 1, 0, 0, 0, 0, 0]);
    assert.equal(columns[1].openKey, '2026-11-10');
    assert.equal(columns[0].openKey, '2026-11-16');
    const late = buildTimelineModel(fixture, { now: Date.parse('2026-11-10T13:00:00Z') });
    late.occurrences = late.occurrences.filter(o => o.occurrenceId === 'o2');
    const lateDays = summarizeDays(late).map(d => ({ ...d, occurrences: d.occurrences.filter(o => o.occurrenceId === 'o2') }));
    assert.equal(weekColumns(lateDays)[1].openKey, '2026-11-17');
});

test('default day is the next start, else the first day', () => {
    const model = buildTimelineModel(forecastFixture(), { now: Date.parse('2026-11-10T11:00:00Z') });
    assert.equal(defaultDayKey(summarizeDays(model), model.now), '2026-11-10');
    const later = buildTimelineModel(forecastFixture(), { now: Date.parse('2026-11-12T00:00:00Z') });
    assert.equal(defaultDayKey(summarizeDays(later), later.now), '2026-11-10');
});

test('selection follows task and start across refreshes', () => {
    const now = Date.parse('2026-11-10T11:00:00Z');
    const model = buildTimelineModel(forecastFixture(), { now });
    const noon = Date.parse('2026-11-10T12:00:00Z');
    assert.deepEqual(resolveSelection(model, { taskId: 'a', start: noon }), { taskId: 'a', occurrenceId: 'o0' });
    assert.deepEqual(resolveSelection(model, { taskId: 'a', start: noon - 3600000 }), { taskId: 'a', occurrenceId: 'o0' });
    assert.deepEqual(resolveSelection(model, { taskId: 'a', start: null }), { taskId: 'a', occurrenceId: null });
    assert.deepEqual(resolveSelection(model, { taskId: 'c', start: noon }), { taskId: 'c', occurrenceId: null });
    assert.deepEqual(resolveSelection(model, { taskId: 'gone', start: noon }), { taskId: 'a', occurrenceId: 'o0' });
    const past = buildTimelineModel(forecastFixture(), { now: Date.parse('2026-11-10T13:00:00Z') });
    assert.deepEqual(resolveSelection(past, { taskId: 'a', start: noon }), { taskId: 'a', occurrenceId: 'o0' });
    const fixture = forecastFixture(); fixture.tasks = []; fixture.triggers = []; fixture.occurrences = []; fixture.overlaps = [];
    assert.deepEqual(resolveSelection(buildTimelineModel(fixture), { taskId: 'a', start: noon }), { taskId: null, occurrenceId: null });
});

const dayOf = (model, i) => summarizeDays(model)[i];
const span = model => ({ rangeStart: model.axis.rangeStart, rangeEnd: model.axis.rangeEnd, now: model.now });

test('first fixture day folds outside, quiet and busy hours', () => {
    const model = buildTimelineModel(forecastFixture(), { now: Date.parse('2026-11-10T11:30:00Z') });
    const segs = buildDayTimeline(dayOf(model, 0), span(model));
    assert.deepEqual(segs.map(s => [s.kind, s.hours]), [['outside', 10], ['quiet', 2], ['busy', 1], ['quiet', 11]]);
    assert.equal(segs[1].containsNow, true);
    const busy = segs[2];
    assert.equal(busy.height, 96);
    assert.deepEqual(busy.events.map(e => [e.occurrence.occurrenceId, e.top, e.height, e.column, e.columns, e.span]), [['o0', 0, 36, 0, 2, 1], ['o1', 0, 36, 1, 2, 1]]);
});

test('a lone block spans the full width and long runs are tall', () => {
    const fixture = forecastFixture(); fixture.overlaps = [];
    fixture.occurrences[1].projectedStart = '2026-11-10T15:00:00Z';
    fixture.occurrences[0].estimatedEnd = '2026-11-10T13:15:00Z'; fixture.occurrences[0].lastRecordedDurationMs = 75 * 60000;
    const model = buildTimelineModel(fixture, { now: 0 });
    const busy = buildDayTimeline(dayOf(model, 0), span(model)).filter(s => s.kind === 'busy');
    assert.equal(busy[0].hours, 2);
    assert.deepEqual([busy[0].events[0].height, busy[0].events[0].span, busy[0].events[0].tall], [120, 1, true]);
    assert.equal(busy[1].events[0].height, 36);
});

test('DST days have 23 or 25 hours and blocks follow real instants', () => {
    const fixture = forecastFixture();
    Object.assign(fixture, { rangeStart: '2026-03-25T22:30:00Z', rangeEnd: '2026-04-01T22:30:00Z', serverTimeZone: 'Europe/Budapest', overlaps: [] });
    fixture.occurrences = [{ ...fixture.occurrences[0], projectedStart: '2026-03-29T03:00:00Z', estimatedEnd: '2026-03-29T03:10:00Z' }];
    const model = buildTimelineModel(fixture, { now: 0 });
    const day = summarizeDays(model).find(d => d.key === '2026-03-29');
    const segs = buildDayTimeline(day, span(model));
    assert.equal(segs.reduce((n, s) => n + s.hours, 0), 23);
    const busy = segs.find(s => s.kind === 'busy');
    assert.equal(busy.start, Date.parse('2026-03-29T03:00:00Z'));
    assert.equal(busy.events[0].top, 0);
});

test('a block crossing the day end is clipped and marked as continuing', () => {
    const fixture = forecastFixture(); fixture.overlaps = [];
    fixture.occurrences = [{ ...fixture.occurrences[0], projectedStart: '2026-11-10T23:50:00Z', estimatedEnd: '2026-11-11T00:40:00Z' }];
    const model = buildTimelineModel(fixture, { now: 0 });
    const busy = buildDayTimeline(dayOf(model, 0), span(model)).find(s => s.kind === 'busy');
    const event = busy.events[0];
    assert.equal(event.continues, true);
    assert.ok(event.top + event.height <= busy.height);
    assert.equal(dayOf(model, 1).occurrences.length, 0);
});

const occ = ids => ids.map(id => ({ occurrenceId: id, task: { category: id === 'c' ? 'Live TV' : 'Library' }, partners: id === 'b' ? [{}] : [] }));

test('agenda filters combine category and overlaps-only', () => {
    const list = occ(['a', 'b', 'c']);
    assert.deepEqual(filterOccurrences(list, {}).map(o => o.occurrenceId), ['a', 'b', 'c']);
    assert.deepEqual(filterOccurrences(list, { category: 'Library' }).map(o => o.occurrenceId), ['a', 'b']);
    assert.deepEqual(filterOccurrences(list, { overlapsOnly: true }).map(o => o.occurrenceId), ['b']);
    assert.deepEqual(filterOccurrences(list, { category: 'Live TV', overlapsOnly: true }), []);
});

test('highlight wraps first to last lit row and tints only partners', () => {
    const list = occ(['a', 'b', 'c', 'd']);
    const blocks = highlightBlocks(list, new Set(['b', 'd']));
    assert.deepEqual(blocks.map(b => [b.highlighted, b.rows.map(r => r.occurrence.occurrenceId + (r.lit ? '*' : ''))]),
        [[false, ['a']], [true, ['b*', 'c', 'd*']]]);
    assert.deepEqual(highlightBlocks(list, new Set()).map(b => b.highlighted), [false]);
    assert.deepEqual(highlightBlocks([], new Set(['a'])), []);
    assert.deepEqual(highlightBlocks(list, new Set(['elsewhere'])).map(b => b.rows.length), [4]);
});

test('highlight ids stay on the clicked day even when a partner is on another day', () => {
    const fixture = forecastFixture();
    fixture.occurrences[1].projectedStart = '2026-11-11T00:05:00Z';
    const model = buildTimelineModel(fixture, { now: 0 });
    const days = summarizeDays(model), o0 = model.occurrences[0];
    assert.deepEqual([...highlightIds(o0, days[0].occurrences)], ['o0']);
    assert.equal(o0.partners.length, 1);
    const same = buildTimelineModel(forecastFixture(), { now: 0 });
    assert.deepEqual([...highlightIds(same.occurrences[0], summarizeDays(same)[0].occurrences)].sort(), ['o0', 'o1']);
});

test('only a run that really ends after midnight is marked as continuing', () => {
    const at = (start, end) => { const f = forecastFixture(); f.overlaps = []; f.occurrences = [{ ...f.occurrences[0], projectedStart: start, estimatedEnd: end }]; return f; };
    const continuing = fixture => { const model = buildTimelineModel(fixture, { now: 0 }); return buildDayTimeline(dayOf(model, 0), span(model)).find(s => s.kind === 'busy').events[0].continues; };
    assert.equal(continuing(at('2026-11-10T23:55:00Z', '2026-11-10T23:55:01Z')), false);
    assert.equal(continuing(at('2026-11-10T23:50:00Z', null)), false);
    assert.equal(continuing(at('2026-11-10T23:50:00Z', '2026-11-11T00:40:00Z')), true);
});

test('the run button follows the reported state, a request in flight and a run that just ended', () => {
    assert.deepEqual(runButton('Idle'), { phase: 'idle', action: 'start', progress: null });
    assert.deepEqual(runButton('Running', { progress: 41.6 }), { phase: 'running', action: 'stop', progress: 42 });
    assert.deepEqual(runButton('Running', { progress: null }), { phase: 'running', action: 'stop', progress: null }, 'unreported progress');
    assert.deepEqual(runButton('Cancelling'), { phase: 'stopping', action: null, progress: null });
    assert.equal(runButton('Idle', { pending: 'start' }).phase, 'starting');
    assert.equal(runButton('Running', { pending: 'stop', progress: 50 }).phase, 'stopping');
    assert.deepEqual(runButton('Idle', { finishing: true }), { phase: 'finishing', action: null, progress: null });
    assert.equal(runButton('Running', { finishing: true, progress: 5 }).phase, 'running', 'a new run wins over the last one finishing');
    assert.equal(runButton(undefined).action, null, 'an unknown state offers no command');
});

test('the run button names the task and its progress for assistive technology', () => {
    assert.equal(runButtonLabel(runButton('Idle'), 'Scan'), 'Run Scan now');
    assert.equal(runButtonLabel(runButton('Running', { progress: 7 }), 'Scan'), 'Scan is running, 7%. Stop task');
    assert.equal(runButtonLabel(runButton('Running'), 'Scan'), 'Scan is running, progress not reported. Stop task');
    assert.equal(runButtonLabel(runButton('Idle', { finishing: true }), 'Scan'), 'Scan finished');
});

test('refused commands explain what to do and never read as success', () => {
    assert.match(taskCommandError({ status: 403 }, 'start'), /administrators/);
    assert.match(taskCommandError({ response: { status: 404 } }, 'start'), /Refresh the timeline/);
    assert.match(taskCommandError({ status: 401 }, 'stop'), /Sign in/);
    assert.match(taskCommandError(new Error('offline'), 'start'), /did not start/);
    assert.match(taskCommandError({ status: 500 }, 'stop'), /did not stop/);
});

test('recent runs read as sentences and unknown outcomes stay unknown', () => {
    assert.deepEqual(describeRun({ outcome: 'Completed', durationMs: 154000 }), { outcome: 'Completed', took: 'in 2 min 34 s' });
    assert.deepEqual(describeRun({ outcome: 'Failed', durationMs: 48000 }), { outcome: 'Failed', took: 'after 48 s' });
    assert.deepEqual(describeRun({ outcome: 'Cancelled', durationMs: null }), { outcome: 'Cancelled', took: '' });
    assert.equal(describeRun({ outcome: '<img>', durationMs: 1 }).outcome, 'Unknown');
});

test('only triggers the calendar cannot place carry a caution', () => {
    assert.equal(needsCaution({ projectionStatus: 'projected' }), false);
    assert.equal(needsCaution({ projectionStatus: 'eventBased' }), false);
    assert.equal(needsCaution({ projectionStatus: 'timingUnknown' }), true);
    assert.equal(needsCaution({ projectionStatus: 'unsupported' }), true);
});

test('tasks fall back to the last result when the response has no recent runs', () => {
    const forecast = forecastFixture();
    const model = buildTimelineModel(forecast, { now: 0 });
    assert.equal(model.tasks.find(t => t.taskId === 'a').recentRuns.length, 1);
    assert.deepEqual(model.tasks.find(t => t.taskId === 'b').recentRuns, []);
    forecast.tasks[0].recentRuns = [{ outcome: 'Failed' }, { outcome: 'Completed' }];
    assert.equal(buildTimelineModel(forecast, { now: 0 }).tasks.find(t => t.taskId === 'a').recentRuns.length, 2);
});

test('time limits read in hours, as Jellyfin shows them', () => {
    assert.equal(timeLimitText(3600000), 'Time limit: 1 hour');
    assert.equal(timeLimitText(9000000), 'Time limit: 2.5 hours');
    assert.equal(timeLimitText(null), '');
    assert.equal(timeLimitText(0), '');
});

test('estimated interval starts are dated, need no caution and stay off the undated list', () => {
    assert.equal(isDated({ projectionStatus: 'estimated' }), true);
    assert.equal(isDated({ projectionStatus: 'timingUnknown' }), false);
    assert.equal(needsCaution({ projectionStatus: 'estimated' }), false);
    assert.equal(explainSource({ projectionStatus: 'estimated', reasonCode: null }).label, 'Estimated');
    const forecast = forecastFixture();
    const interval = forecast.triggers.find(t => t.type === 'IntervalTrigger');
    const before = buildTimelineModel(forecast, { now: 0 }).offCalendarSourceCount;
    interval.projectionStatus = 'estimated'; interval.reasonCode = null;
    const model = buildTimelineModel(forecast, { now: 0 });
    assert.equal(model.offCalendarSourceCount, before - 1);
    assert.ok(!model.offCalendar.some(s => s.sourceId === interval.sourceId));
});

test('disabled tasks group apart, carry a caution and explain that Run now still works', () => {
    const forecast = forecastFixture();
    forecast.tasks[1].enabled = false;
    const source = forecast.triggers.find(t => t.taskId === forecast.tasks[1].taskId);
    source.projectionStatus = 'disabled'; source.reasonCode = 'taskDisabled';
    forecast.occurrences = forecast.occurrences.filter(o => o.sourceId !== source.sourceId);
    forecast.overlaps = forecast.overlaps.filter(p => forecast.occurrences.some(o => o.occurrenceId === p.firstOccurrenceId) && forecast.occurrences.some(o => o.occurrenceId === p.secondOccurrenceId));
    const model = buildTimelineModel(forecast, { now: 0 });
    const group = model.offCalendarGroups.find(g => g.id === 'disabled');
    assert.deepEqual(group.items.map(s => s.sourceId), [source.sourceId]);
    assert.equal(needsCaution(source), true);
    assert.match(explainSource(source).reason, /Run now still runs it/);
    assert.equal(explainSource(source).label, 'Won’t run');
});

test('starts joined by overlaps count once, however many pairs they make', () => {
    const pair = (a, b) => ({ firstOccurrenceId: a, secondOccurrenceId: b });
    const ten = Array.from({ length: 10 }, (_, i) => `o${i}`);
    const allPairs = ten.flatMap((a, i) => ten.slice(i + 1).map(b => pair(a, b)));
    assert.equal(allPairs.length, 45);
    assert.equal(countOverlapGroups(allPairs), 1);
    assert.equal(countOverlapGroups([pair('a', 'b'), pair('c', 'd')]), 2);
    assert.equal(countOverlapGroups([]), 0);
});

test('a task can run long when its history or its kind of work says so, not its last run', () => {
    for (const weight of ['sometimes', 'heavy', 'likely']) assert.equal(canRunLong({ load: { weight } }), true, weight);
    for (const weight of ['light', 'unknown']) assert.equal(canRunLong({ load: { weight } }), false, weight);
    assert.equal(canRunLong({}), false);
});

test('a task load reads as what it usually and at most takes', () => {
    assert.equal(describeLoad({ weight: 'sometimes', runs: 60, longRuns: 3, usualMs: 1000, longestMs: 1440000 }), 'Usually 1 s, up to 24 min · over a minute in 3 of 60 runs');
    assert.equal(describeLoad({ weight: 'light', runs: 30, longRuns: 0, usualMs: 900, longestMs: 3000 }), 'Always quick: 3 s at most in 30 runs');
    assert.equal(describeLoad({ weight: 'heavy', runs: 9, longRuns: 9, usualMs: 1200000, longestMs: 2700000 }), 'Usually 20 min, up to 45 min');
    assert.equal(describeLoad({ weight: 'heavy', runs: 1, longRuns: 1, usualMs: 600000, longestMs: 600000 }), 'Took 10 min in its only recorded run');
    assert.match(describeLoad({ weight: 'likely', runs: 4 }), /something new to process/);
    assert.match(describeLoad({ weight: 'unknown', runs: 1 }), /Not enough history/);
    assert.match(describeLoad(undefined), /Not enough history/);
    assert.equal(shortLoad({ weight: 'sometimes', longestMs: 1440000 }), 'up to 24 min');
    assert.equal(shortLoad({ weight: 'heavy', usualMs: 1200000 }), 'usually 20 min');
    assert.equal(shortLoad({ weight: 'likely' }), 'can run long');
});

test('shared starts that are not flagged say why', () => {
    const task = (name, weight) => ({ name, load: { weight } });
    assert.match(quietReason(task('A', 'light'), [task('B', 'heavy')]), /this task is always quick/);
    assert.match(quietReason(task('A', 'unknown'), [task('B', 'light')]), /whether this task can run long/);
    assert.match(quietReason(task('A', 'heavy'), [task('B', 'light')]), /the others are always quick/);
    assert.equal(quietReason(task('A', 'heavy'), [task('B', 'light'), task('C', 'unknown')]), 'Not flagged: not enough history yet for C.');
    assert.equal(quietReason(task('A', 'heavy'), [task('C', 'unknown')]), 'Not flagged: not enough history yet for them.');
    assert.equal(listNames(['A', 'B', 'C', 'D', 'E', 'F']), 'A, B, C, D and 2 more');
});

test('a shared start is flagged only when both tasks can run long', () => {
    const forecast = forecastFixture(), weigh = (a, b) => {
        forecast.tasks[0].load = { weight: a }; forecast.tasks[1].load = { weight: b };
        return buildTimelineModel(forecast, { now: 0 });
    };
    const quiet = weigh('heavy', 'light');
    assert.equal(quiet.overlapCount, 0);
    assert.equal(quiet.sharedStartCount, 1);
    const shared = quiet.occurrences.find(o => o.alongside.length);
    assert.deepEqual(shared.partners, []);
    assert.equal(shared.alongside.length, 1);
    const flagged = weigh('sometimes', 'likely');
    assert.equal(flagged.overlapCount, 1);
    assert.equal(flagged.sharedStartCount, 0);
    for (const pair of forecast.overlaps) pair.kind = 'possibleDurationOverlap';
    assert.equal(weigh('heavy', 'light').sharedStartCount, 0, 'running during a long task is not a shared start');
});
