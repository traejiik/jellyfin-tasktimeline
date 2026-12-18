import assert from 'node:assert/strict';
import test from 'node:test';
import { createForecastMonitor, sendTaskCommand, settleTaskCommand, lastRunKey } from '../../src/Jellyfin.Plugin.TaskTimeline/Web/timeline.js';

test('forecast rejects old responses and preserves successful data on refresh failure', async () => {
    let resolve;
    let fetch = () => new Promise(done => { resolve = done; });
    const data = [], statuses = [];
    const monitor = createForecastMonitor(() => fetch(), { onForecast: x => data.push(x), onStatus: x => statuses.push(x) });
    const opening = monitor.start();
    monitor.stop(); resolve({ id: 'late' }); await opening;
    assert.equal(data.length, 0);
    fetch = async () => ({ id: 'good' });
    await monitor.start();
    fetch = async () => { throw new Error('offline'); };
    await monitor.refresh();
    assert.deepEqual(data, [{ id: 'good' }]);
    assert.equal(statuses.at(-1), 'stale');
    monitor.stop();
});

test('newer refresh wins and forbidden access disables automatic work', async () => {
    const resolvers = [], data = [], statuses = [];
    const monitor = createForecastMonitor(() => new Promise(done => resolvers.push(done)), { onForecast: x => data.push(x), onStatus: x => statuses.push(x) });
    const first = monitor.start(), second = monitor.refresh();
    resolvers[1]('new'); await second; resolvers[0]('old'); await first;
    assert.deepEqual(data, ['new']); monitor.stop();
    let calls = 0;
    const blocked = createForecastMonitor(async () => { calls++; throw { status: 403 }; }, { onForecast() {}, onStatus: x => statuses.push(x) });
    await blocked.start(); await blocked.refresh();
    assert.equal(calls, 1); assert.equal(statuses.at(-1), 'forbidden'); blocked.stop();
});

test('a previous opening cannot install an extra polling timer after reopening', async () => {
    const originalSet = globalThis.setInterval, originalClear = globalThis.clearInterval;
    const timers = new Set(), pending = [];
    globalThis.setInterval = () => { const timer = {}; timers.add(timer); return timer; };
    globalThis.clearInterval = timer => timers.delete(timer);
    const monitor = createForecastMonitor(() => new Promise(resolve => pending.push(resolve)), { onForecast() {}, onStatus() {} });
    try {
        const first = monitor.start(); monitor.stop(); const second = monitor.start();
        pending[1]({}); await second; pending[0]({}); await first;
        assert.equal(timers.size, 1);
        monitor.stop(); assert.equal(timers.size, 0);
    } finally { globalThis.setInterval = originalSet; globalThis.clearInterval = originalClear; }
});

test('task commands call the native running-task endpoint with an encoded ID', async () => {
    const calls = [];
    const api = { getUrl: path => `/base/${path}`, ajax: async request => { calls.push(request); } };
    await sendTaskCommand(api, 'start', 'a/b');
    await sendTaskCommand(api, 'stop', 'id1');
    assert.deepEqual(calls, [
        { url: '/base/ScheduledTasks/Running/a%2Fb', type: 'POST' },
        { url: '/base/ScheduledTasks/Running/id1', type: 'DELETE' }
    ]);
    await assert.rejects(sendTaskCommand(api, 'delete', 'id1'));
    assert.equal(calls.length, 2);
});

test('a sent command settles on a new state, a newer last run or its short wait', () => {
    const task = (state, startedAt = 't0') => ({ state, lastExecution: startedAt ? { startedAt } : null });
    const entry = { pending: 'start', sending: false, from: 'Idle', fromRun: 't0', until: 1000 };
    assert.equal(settleTaskCommand({ ...entry, sending: true }, task('Running'), 2000), null, 'still sending');
    assert.equal(settleTaskCommand(entry, task('Idle'), 999), null);
    assert.deepEqual(settleTaskCommand(entry, task('Running'), 999), { finished: false });
    assert.deepEqual(settleTaskCommand(entry, task('Idle', 't1'), 999), { finished: true }, 'a run too short to observe');
    assert.equal(settleTaskCommand({ ...entry, pending: 'stop', from: 'Running' }, task('Running', 't1'), 999), null, 'a result that arrives before the state changes');
    assert.deepEqual(settleTaskCommand({ ...entry, pending: 'stop', from: 'Running' }, task('Idle', 't1'), 999), { finished: false });
    assert.deepEqual(settleTaskCommand(entry, task('Idle'), 1000), { finished: false }, 'the wait ends');
    assert.equal(lastRunKey(task('Idle', null)), null);
});
