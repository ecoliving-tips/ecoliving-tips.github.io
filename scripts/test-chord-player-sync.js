const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

function playerHarness(script) {
    const intervals = new Map();
    let nextInterval = 1;
    let playerOptions;
    const player = {
        time: 1,
        state: 2,
        getCurrentTime() { return this.time; },
        getDuration() { return 5; },
        getPlayerState() { return this.state; },
        seekTo(time) { this.pendingTime = time; },
        playVideo() {},
    };
    function element() {
        return {
            children: [], dataset: {}, style: {}, textContent: '', handlers: {},
            classList: { toggle() {}, add() {}, remove() {} },
            appendChild(child) { this.children.push(child); },
            addEventListener(type, handler) { this.handlers[type] = handler; },
            querySelectorAll() { return this.children; },
            scrollIntoView() { this.scrollCount = (this.scrollCount || 0) + 1; },
            set innerHTML(value) { this.children = []; },
        };
    }
    const elements = Object.fromEntries(
        ['chord-timeline', 'current-chord', 'transpose-value', 'transpose-up',
            'transpose-down', 'transpose-reset'].map(id => [id, element()])
    );
    const currentCard = { querySelector: selector =>
        selector === '.npp-chord-name' ? elements['current-chord'] : null };
    elements['now-playing-panel'] = {
        dataset: {},
        querySelector: selector => selector === '.npp-card.current' ? currentCard : null,
        querySelectorAll: () => [],
    };
    const chords = [
        { chord: 'C', time: 0.5, duration: 1.5 },
        { chord: 'G', time: 2, duration: 3 },
    ];
    const utils = {
        getDisplayChord: (chord, beginner, capo, transpose) => transpose ? `${chord}+${transpose}` : chord,
        transposeChord: (chord, transpose) => transpose ? `${chord}+${transpose}` : chord,
    };
    const youtube = { Player: function (id, options) { playerOptions = options; return player; } };
    const document = {
        readyState: script === 'chord-page-player.js' ? 'complete' : 'loading',
        addEventListener() {},
        createElement: element,
        getElementById: id => elements[id] || null,
        querySelector: () => null,
        querySelectorAll: () => [],
        head: { appendChild() {} },
    };
    const window = {
        CHORD_DATA: chords, YOUTUBE_VIDEO_ID: 'test', ChordUtils: utils,
        YT: youtube, location: { origin: 'https://example.test' },
    };
    const context = vm.createContext({
        window, document, ChordUtils: utils, YT: youtube, player,
        localStorage: { getItem: () => null },
        setTimeout() {},
        setInterval: callback => { const id = nextInterval++; intervals.set(id, callback); return id; },
        clearInterval: id => intervals.delete(id),
        console,
    });
    const source = fs.readFileSync(path.join(__dirname, '..', 'js', script), 'utf8');
    vm.runInContext(source, context);
    return {
        context, window, player, elements,
        options: () => playerOptions,
        tick: () => [...intervals.values()].forEach(callback => callback()),
        intervalCount: () => intervals.size,
    };
}

test('finder switches the practice layout when the source changes', () => {
    const h = playerHarness('chord-finder.js');
    let hasVideo;
    const surface = { classList: { toggle: (name, enabled) => {
        assert.equal(name, 'has-youtube-player');
        hasVideo = enabled;
    } } };
    h.elements['results-section'] = {
        style: {},
        querySelector: selector => selector === '.song-practice-surface' ? surface : null,
    };
    vm.runInContext(`
        hideProgress = () => {};
        updateAnalysisSummary = () => ({ chordCount: 2, detectedKey: null, elapsedMilliseconds: null });
        trackAnalyticsEvent = () => {};
        renderChordTimeline = () => {};
        initYouTubePlayer = () => {};
        initAudioPlayer = () => {};
        youtubeVideoId = 'test';
        showResults();
    `, h.context);
    assert.equal(hasVideo, true);
    vm.runInContext(`youtubeVideoId = null; selectedFile = {}; showResults();`, h.context);
    assert.equal(hasVideo, false);
});

test('finder follows paused YouTube seeks and refreshes transpose immediately', () => {
    const h = playerHarness('chord-finder.js');
    vm.runInContext(`
        chordData = { chords: window.CHORD_DATA };
        ytPlayer = player;
        renderChordTimeline();
        onYTStateChange({ data: 2 });
    `, h.context);
    assert.equal(h.intervalCount(), 1);
    assert.equal(h.elements['current-chord'].textContent, 'C');
    h.player.time = 2.5;
    h.tick();
    assert.equal(h.elements['current-chord'].textContent, 'G');
    assert.equal(h.elements['chord-timeline'].children[1].scrollCount, undefined);
    h.player.state = 1;
    vm.runInContext('onYTStateChange({ data: 1 })', h.context);
    assert.equal(h.elements['chord-timeline'].children[1].scrollCount, 1);
    h.player.state = 2;
    vm.runInContext('applyTranspose(1)', h.context);
    assert.equal(h.elements['current-chord'].textContent, 'G+1');
    vm.runInContext(`
        ytPlayer = null;
        audioPlayer = { currentTime: 2.5, duration: 5 };
        updateChordSync();
        handleAudioSeek({ target: { value: 0 } });
    `, h.context);
    assert.equal(h.elements['current-chord'].textContent, '—');
    vm.runInContext('onYTStateChange({ data: 0 })', h.context);
    assert.equal(h.intervalCount(), 0);
});

test('chord page follows paused YouTube seeks and refreshes transpose immediately', () => {
    const h = playerHarness('chord-page-player.js');
    h.window.onYouTubeIframeAPIReady();
    h.options().events.onReady({ target: h.player });
    h.options().events.onStateChange({ data: 2 });
    assert.equal(h.intervalCount(), 1);
    assert.equal(h.elements['current-chord'].textContent, 'C');
    h.elements['chord-timeline'].children[1].handlers.click();
    assert.equal(h.player.pendingTime, 2);
    assert.equal(h.elements['current-chord'].textContent, 'C');
    h.player.time = h.player.pendingTime;
    h.tick();
    assert.equal(h.elements['current-chord'].textContent, 'G');
    assert.equal(h.elements['chord-timeline'].children[1].scrollCount, undefined);
    h.player.state = 1;
    h.options().events.onStateChange({ data: 1 });
    assert.equal(h.elements['chord-timeline'].children[1].scrollCount, 1);
    h.player.state = 2;
    h.elements['transpose-up'].handlers.click();
    assert.equal(h.elements['current-chord'].textContent, 'G+1');
    h.elements['transpose-reset'].handlers.click();
    assert.equal(h.elements['current-chord'].textContent, 'G');
    h.player.time = 0;
    h.elements['transpose-up'].handlers.click();
    assert.equal(h.elements['current-chord'].textContent, '—');
    h.options().events.onStateChange({ data: 0 });
    assert.equal(h.intervalCount(), 0);
});
