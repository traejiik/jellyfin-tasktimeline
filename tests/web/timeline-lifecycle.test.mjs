import assert from 'node:assert/strict';
import test from 'node:test';
import { createForecastMonitor, sendTaskCommand, settleTaskCommand } from '../../src/Jellyfin.Plugin.TaskTimeline/Web/timeline.js';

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

test('a sent command stays pending until the state changes or its short wait ends', () => {
    const entry = { sending: false, from: 'Idle', until: 1000 };
    assert.equal(settleTaskCommand({ ...entry, sending: true }, 'Running', 2000), false, 'still sending');
    assert.equal(settleTaskCommand(entry, 'Idle', 999), false);
    assert.equal(settleTaskCommand(entry, 'Running', 999), true);
    assert.equal(settleTaskCommand(entry, 'Idle', 1000), true, 'a run too short to observe');
});
