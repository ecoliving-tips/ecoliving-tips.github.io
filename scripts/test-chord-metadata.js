'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { formatChordPageTitle, formatChordPageDescription } = require('../build');

test('removes a duplicated artist suffix without truncating the song or artist', () => {
    const title = 'Tell me, how is Heaven - May the Lord Studio';
    const artist = 'May the Lord Studio';
    assert.equal(formatChordPageTitle(title, artist), 'Tell me, how is Heaven Chords by May the Lord Studio | Swaram');
    const description = formatChordPageDescription(title, artist);
    assert.match(description, /^Free Tell me, how is Heaven chords by May the Lord Studio\./);
    assert.ok(!description.includes('...'));
});

test('keeps existing short metadata and does not remove partial artist matches', () => {
    assert.equal(formatChordPageTitle('Jefferson', 'FSTVLST'), 'Jefferson Chords by FSTVLST | Swaram');
    assert.equal(formatChordPageTitle('Song - Artist Live', 'Artist'), 'Song - Artist Live Chords by Artist | Swaram');
    assert.equal(formatChordPageTitle('Song - ARTIST', 'Artist'), 'Song Chords by Artist | Swaram');
});

test('uses available space for long names and keeps metadata within limits', () => {
    const title = 'A short song';
    const artist = 'An Artist With An Exceptionally Long And Detailed Name';
    const result = formatChordPageTitle(title, artist);
    assert.equal(result, 'A short song Chords by An Artist With An Exceptionall... | Swaram');
    assert.ok(result.length <= 65);

    const description = formatChordPageDescription(
        'An unusually long song title that should remain readable',
        'An artist with a long name'
    );
    assert.match(description, /^Free An unusually long song title that should remain readable chords by An artist with a long name\./);
    assert.ok(!description.includes('...'));

    const longTitle = 'Long 🎵 melody '.repeat(20);
    const longArtist = 'Long artist '.repeat(20);
    for (const [value, limit] of [
        [formatChordPageTitle(longTitle, longArtist), 65],
        [formatChordPageDescription(longTitle, longArtist), 160],
    ]) {
        assert.ok(value.length <= limit);
        assert.doesNotMatch(value, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    }
});
