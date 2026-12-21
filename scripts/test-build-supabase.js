'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fetchGeneratedChords } = require('../build');

const row = (videoId, createdAt) => ({ video_id: videoId, created_at: createdAt });
const response = data => new Response(JSON.stringify(data), { status: 200 });

test('paginates by video ID and restores newest-first order, including timestamp ties', async () => {
    const first = Array.from({ length: 50 }, (_, index) =>
        row(`video${String(100 - index).padStart(3, '0')}`, '2026-01-01T00:00:00+00:00'));
    first[0].created_at = '2026-01-02T00:00:00.123400+00:00';
    const last = [
        row('video050', '2026-01-02T00:00:00.123900+00:00'),
        row('video049', '2025-12-31T19:00:00-05:00'),
    ];
    const calls = [];
    const result = await fetchGeneratedChords({
        fetchImpl: async (url, options) => {
            calls.push({ url: new URL(url), range: options.headers.Range });
            return response(calls.length === 1 ? first : last);
        },
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].url.searchParams.get('order'), 'video_id.desc');
    assert.equal(calls[0].url.searchParams.get('video_id'), null);
    assert.equal(calls[1].url.searchParams.get('video_id'), 'lt.video051');
    assert.deepEqual(calls.map(call => call.range), ['0-49', '0-49']);
    assert.equal(result.length, 52);
    assert.deepEqual(result.slice(0, 3).map(entry => entry.video_id), ['video050', 'video100', 'video099']);
    assert.equal(result.at(-1).video_id, 'video049');
});

test('retries transient errors without advancing the cursor', async () => {
    const urls = [];
    const delays = [];
    const result = await fetchGeneratedChords({
        fetchImpl: async url => {
            urls.push(url);
            return urls.length === 1 ? new Response('unavailable', { status: 503 }) : response([row('abc', '2026-01-01T00:00:00Z')]);
        },
        sleep: async ms => delays.push(ms),
    });
    assert.equal(result.length, 1);
    assert.deepEqual(delays, [1000]);
    assert.equal(urls[0], urls[1]);
});

test('reduces page size on a database timeout without skipping entries', async () => {
    const entries = Array.from({ length: 25 }, (_, index) =>
        row(`video${String(100 - index).padStart(3, '0')}`, '2026-01-01T00:00:00Z'));
    const calls = [];
    const result = await fetchGeneratedChords({
        fetchImpl: async (url, options) => {
            calls.push({ url: new URL(url), range: options.headers.Range });
            if (calls.length === 1) return new Response('{"code":"57014"}', { status: 500 });
            return response(calls.length === 2 ? entries : [row('video075', '2026-01-01T00:00:00Z')]);
        },
    });
    assert.deepEqual(calls.map(call => call.range), ['0-49', '0-24', '0-24']);
    assert.equal(calls[1].url.searchParams.get('video_id'), null);
    assert.equal(calls[2].url.searchParams.get('video_id'), 'lt.video076');
    assert.equal(result.length, 26);
});

test('rejects duplicate IDs instead of publishing an incomplete catalog', async () => {
    const entries = Array.from({ length: 50 }, (_, index) =>
        row(`video${String(100 - index).padStart(3, '0')}`, '2026-01-01T00:00:00Z'));
    let calls = 0;
    const result = await fetchGeneratedChords({
        fetchImpl: async () => response(++calls === 1 ? entries : [entries[0]]),
    });
    assert.equal(result, null);
});
