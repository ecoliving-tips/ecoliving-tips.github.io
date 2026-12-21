const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('playback controls are placed between Now Playing and the chord timeline', () => {
    const finder = read('chord-finder.html');
    const youtube = finder.indexOf('id="youtube-player-container"');
    const now = finder.indexOf('id="now-playing-panel"');
    const audio = finder.indexOf('id="audio-player-container"');
    const timeline = finder.indexOf('id="chord-timeline"');
    assert.ok(now >= 0 && now < audio && audio < youtube && youtube < timeline);

    const chordPage = read(path.join('templates', 'chords-page.html'));
    const chordNow = chordPage.indexOf('id="now-playing-panel"');
    const chordYoutube = chordPage.indexOf('{{YOUTUBE_EMBED}}');
    const chordTimeline = chordPage.indexOf('id="chord-timeline"');
    assert.ok(chordNow >= 0 && chordNow < chordYoutube && chordYoutube < chordTimeline);
});

test('the mobile YouTube layout places the timeline after the player', () => {
    const css = read(path.join('css', 'styles.css'));
    const selector = '.song-practice-surface:has(> .youtube-player-container):is(.has-youtube-player, :not(:has(> .audio-player-container))) {';
    const start = css.indexOf(selector);
    assert.notEqual(start, -1);
    const rule = css.slice(start, css.indexOf('}', start));
    assert.match(rule, /"now"\s*"player"\s*"timeline"/);
});

function feedbackPage(error = null) {
    const elements = {};
    for (const id of ['request-form', 'submit-btn', 'success-message', 'error-message',
        'submit-another-btn', 'website', 'email', 'message', 'error-text']) {
        elements[id] = {
            value: '', style: {}, textContent: '', disabled: false,
            addEventListener(type, handler) { this[type] = handler; },
        };
    }
    elements['request-form'].reset = () => {};
    let submitted;
    let now = 0;
    const storage = new Map();
    const context = {
        Date: { now: () => now },
        document: { readyState: 'complete', getElementById: id => elements[id] || null },
        window: {
            supabase: { createClient: () => ({
                from: table => ({
                    insert: async rows => {
                        submitted = { table, rows };
                        return { error };
                    },
                }),
            }) },
        },
        sessionStorage: {
            getItem: key => storage.get(key),
            setItem: (key, value) => storage.set(key, value),
        },
        console: { error() {} },
    };
    vm.runInNewContext(read(path.join('js', 'request-page.js')), context);
    return {
        elements,
        advance: value => { now = value; },
        submit: () => elements['request-form'].submit({ preventDefault() {} }),
        submitted: () => submitted,
    };
}

test('feedback submits a message without a song title', async () => {
    const page = feedbackPage();
    page.elements.email.value = 'listener@example.com';
    page.elements.message.value = '  Please improve playback.  ';
    page.advance(2000);
    await page.submit();
    assert.equal(page.submitted().table, 'song_requests');
    assert.equal(page.submitted().rows[0].song_title, 'Website feedback');
    assert.equal(page.submitted().rows[0].message, 'Please improve playback.');
    assert.equal(page.elements['success-message'].style.display, 'block');
    assert.equal(page.elements['submit-btn'].textContent, 'Send Feedback');
    page.elements['submit-another-btn'].click();
    assert.equal(page.elements['request-form'].style.display, '');
    assert.equal(page.elements['success-message'].style.display, 'none');
});

test('empty feedback and database errors do not report success', async () => {
    const empty = feedbackPage();
    empty.elements.email.value = 'listener@example.com';
    empty.advance(2000);
    await empty.submit();
    assert.equal(empty.submitted(), undefined);
    assert.equal(empty.elements['error-message'].style.display, 'block');
    assert.match(empty.elements['error-text'].textContent, /enter your email and feedback/i);
    empty.elements.message.value = 'A suggestion';
    await empty.submit();
    assert.equal(empty.elements['success-message'].style.display, 'block');

    const failed = feedbackPage(new Error('database unavailable'));
    failed.elements.email.value = 'listener@example.com';
    failed.elements.message.value = 'A suggestion';
    failed.advance(2000);
    await failed.submit();
    assert.equal(failed.elements['error-message'].style.display, 'block');
    assert.notEqual(failed.elements['success-message'].style.display, 'block');
    assert.equal(failed.elements['submit-btn'].disabled, false);
});
