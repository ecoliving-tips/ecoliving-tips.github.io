/**
 * Swaram - Static Site Generator (build.js)
 *
 * Reads songs/index.json and song .md files, generates:
 *   - Static song pages at /songs/<id>/index.html
 *   - Lyrics-only pages at /lyrics/<id>/index.html
 *   - Category landing pages at /category/<slug>/index.html
 *   - Artist landing pages at /artist/<slug>/index.html
 *   - Updated sitemap.xml
 *
 * Run:  node build.js
 * No npm dependencies — uses only Node.js built-ins.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execSync } = require('child_process');

const BASE_URL = 'https://ecoliving-tips.github.io';
const ROOT = __dirname;
const today = new Date().toISOString().split('T')[0];
const META_TITLE_MAX_LENGTH = 65;
const META_DESCRIPTION_MAX_LENGTH = 160;

// ===== Utilities =====

function slugify(text) {
    return text.toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
}

function escapeHtml(str) {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function cleanMetadataText(value, fallback) {
    const text = String(value ?? '')
        .replace(/[\u0000-\u001F\u007F\u200B-\u200F\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return text || fallback;
}

function truncateMetadataText(text, maxLength) {
    if (text.length <= maxLength) return text;
    if (maxLength <= 3) return text.slice(0, maxLength);
    return `${text.slice(0, maxLength - 3).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}...`;
}

function chordMetadataNames(title, artist) {
    const safeTitle = cleanMetadataText(title, 'Unknown Song');
    const safeArtist = cleanMetadataText(artist, 'Unknown Artist');
    const duplicateSuffix = ` - ${safeArtist}`;
    if (safeTitle.length > duplicateSuffix.length &&
        safeTitle.toLowerCase().endsWith(duplicateSuffix.toLowerCase())) {
        return { title: safeTitle.slice(0, -duplicateSuffix.length).trimEnd(), artist: safeArtist };
    }
    return { title: safeTitle, artist: safeArtist };
}

function fitMetadataNames(title, artist, availableLength, minimumArtistLength) {
    const artistLength = Math.min(artist.length, Math.max(minimumArtistLength, Math.floor(availableLength * 0.35)));
    const titleLength = Math.min(title.length, availableLength - artistLength);
    return {
        title: truncateMetadataText(title, titleLength),
        artist: truncateMetadataText(artist, availableLength - titleLength),
    };
}

function formatChordPageTitle(title, artist) {
    const { title: safeTitle, artist: safeArtist } = chordMetadataNames(title, artist);
    const connector = ' Chords by ';
    const suffix = ' | Swaram';
    const fullTitle = `${safeTitle}${connector}${safeArtist}${suffix}`;

    if (fullTitle.length <= META_TITLE_MAX_LENGTH) return fullTitle;

    const availableCoreLength = META_TITLE_MAX_LENGTH - connector.length - suffix.length;
    const names = fitMetadataNames(safeTitle, safeArtist, availableCoreLength, 18);
    return `${names.title}${connector}${names.artist}${suffix}`;
}

function formatChordPageDescription(title, artist) {
    const { title: safeTitle, artist: safeArtist } = chordMetadataNames(title, artist);
    const prefix = 'Free ';
    const connector = ' chords by ';
    const suffix = '. AI-detected guitar and keyboard chords with a play-along timeline and diagrams. No signup.';
    const description = `${prefix}${safeTitle}${connector}${safeArtist}${suffix}`;

    if (description.length <= META_DESCRIPTION_MAX_LENGTH) return description;

    const compactSuffix = '. AI-detected chords, diagrams and timeline. No signup.';
    const compactDescription = `${prefix}${safeTitle}${connector}${safeArtist}${compactSuffix}`;
    if (compactDescription.length <= META_DESCRIPTION_MAX_LENGTH) return compactDescription;

    const availableNameLength = META_DESCRIPTION_MAX_LENGTH - prefix.length - connector.length - compactSuffix.length;
    const names = fitMetadataNames(safeTitle, safeArtist, availableNameLength, 12);
    return `${prefix}${names.title}${connector}${names.artist}${compactSuffix}`;
}

function formatChordPageSummary(title, artist, chordCount, hasVideo) {
    const safeTitle = cleanMetadataText(title, 'Unknown Song');
    const safeArtist = cleanMetadataText(artist, 'Unknown Artist');
    const eventLabel = chordCount === 1 ? 'chord event' : 'chord events';
    const videoSuffix = hasVideo ? ' with a synchronized source video' : '';
    return `${safeTitle} by ${safeArtist} has ${chordCount} AI-detected ${eventLabel} for guitar and keyboard practice${videoSuffix}.`;
}

function mkdirp(dir) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

function minifyCSS(css) {
    return css
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\s+/g, ' ')
        .replace(/\s*([{}:;,>~+])\s*/g, '$1')
        .replace(/;}/g, '}')
        .replace(/calc\([^)]*\)/g, m => m.replace(/(\d)([+-])(\d)/g, '$1 $2 $3'))
        .trim();
}

// ===== Frontmatter Parser =====

function parseFrontmatter(content) {
    // Normalize Windows \r\n to \n
    content = content.replace(/\r\n/g, '\n');
    const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    if (!match) return { metadata: {}, body: content };

    const metadata = {};
    match[1].split('\n').forEach(line => {
        const [key, ...valueParts] = line.split(':');
        if (key && valueParts.length) {
            metadata[key.trim()] = valueParts.join(':').trim();
        }
    });
    return { metadata, body: match[2] };
}

// ===== Chord Content Renderers (exact port from songs.js) =====

function formatChordContentHTML(content) {
    let html = '';
    const lines = content.split('\n');
    let sectionCount = 0;
    // Injected after 2nd section (e.g. after Chorus) — slot separate from the post-content unit
    const MID_AD = '<div class="ad-container" data-swaram-ad-layout="in-article" data-swaram-ad-format="fluid" data-swaram-ad-slot="3762874972" style="text-align:center;margin:1.5rem auto;max-width:728px;"></div>\n';

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();

        if (!line) {
            html += '<div class="song-spacer"></div>\n';
            continue;
        }

        const sectionMatch = line.match(/^\{(.+)\}$/);
        if (sectionMatch) {
            html += `<h3 class="section-label">${escapeHtml(sectionMatch[1])}</h3>\n`;
            sectionCount++;
            if (sectionCount === 2) html += MID_AD;
            continue;
        }

        if (line.startsWith('# ')) continue;
        if (line.startsWith('## ')) continue;
        if (line.startsWith('### ')) {
            html += `<h3 class="section-label">${escapeHtml(line.substring(4))}</h3>\n`;
            continue;
        }

        if (line.startsWith('||') && line.endsWith('||')) {
            const chordsLine = line.replace(/^\|\||\|\|$/g, '').trim();
            const chords = chordsLine.split('|').map(c => c.trim()).filter(c => c);
            if (chords.length > 0) {
                html += '<div class="chord-progression"><div class="chord-line">';
                chords.forEach(bar => {
                    const subChords = bar.split(/\s+/).filter(c => c);
                    if (subChords.length > 1) {
                        html += '<span class="bar-group">';
                        subChords.forEach(chord => {
                            html += `<span class="chord" data-original="${escapeHtml(chord)}">${escapeHtml(chord)}</span>`;
                        });
                        html += '</span>';
                    } else {
                        html += `<span class="chord" data-original="${escapeHtml(bar)}">${escapeHtml(bar)}</span>`;
                    }
                });
                html += '</div></div>\n';
            }
            continue;
        }

        if (line.includes('[') && line.includes(']')) {
            html += parseChordLyricLineHTML(line) + '\n';
            continue;
        }

        html += `<div class="lyric-only-line">${escapeHtml(line)}</div>\n`;
    }

    return html;
}

function parseChordLyricLineHTML(line) {
    let html = '<div class="chord-lyric-line">';
    const regex = /\[([^\]]+)\]([^\[]*)/g;
    let match;

    const firstBracket = line.indexOf('[');
    if (firstBracket > 0) {
        const textBefore = line.substring(0, firstBracket);
        if (textBefore.trim()) {
            html += `<span class="chord-lyric-pair"><span class="chord-name empty"></span><span class="lyric-text">${escapeHtml(textBefore)}</span></span>`;
        }
    }

    while ((match = regex.exec(line)) !== null) {
        const chord = match[1];
        const text = match[2];
        html += `<span class="chord-lyric-pair"><span class="chord-name" data-original="${escapeHtml(chord)}">${escapeHtml(chord)}</span><span class="lyric-text">${text ? escapeHtml(text) : '&nbsp;'}</span></span>`;
    }

    html += '</div>';
    return html;
}

// ===== Lyrics Stripper =====

function stripChordsFromContent(content) {
    let html = '';
    const lines = content.split('\n');

    for (const rawLine of lines) {
        const line = rawLine.trim();

        if (!line) {
            html += '<div class="song-spacer"></div>\n';
            continue;
        }

        const sectionMatch = line.match(/^\{(.+)\}$/);
        if (sectionMatch) {
            html += `<h3 class="section-label">${escapeHtml(sectionMatch[1])}</h3>\n`;
            continue;
        }

        if (line.startsWith('# ') || line.startsWith('## ')) continue;
        if (line.startsWith('### ')) {
            html += `<h3 class="section-label">${escapeHtml(line.substring(4))}</h3>\n`;
            continue;
        }

        // Skip chord-only progression lines
        if (line.startsWith('||') && line.endsWith('||')) continue;

        // Strip [Chord] notation from chord+lyric lines
        if (line.includes('[') && line.includes(']')) {
            const stripped = line.replace(/\[([^\]]+)\]/g, '');
            if (stripped.trim()) {
                html += `<div class="lyric-line">${escapeHtml(stripped)}</div>\n`;
            }
            continue;
        }

        html += `<div class="lyric-line">${escapeHtml(line)}</div>\n`;
    }

    return html;
}

/**
 * Reads <songId>.ml.txt and generates Malayalam lyrics HTML.
 * Plain Malayalam lyrics — one line per lyric line, blank lines as spacers.
 * Returns empty string if no .ml.txt file exists.
 */
function formatMalayalamLyrics(songId) {
    const mlPath = path.join(ROOT, 'songs', `${songId}.ml.txt`);
    if (!fs.existsSync(mlPath)) return '';

    let content = fs.readFileSync(mlPath, 'utf-8').replace(/\r\n/g, '\n');
    let html = '';
    const lines = content.split('\n');

    let consecutiveBlanks = 0;

    for (const rawLine of lines) {
        const line = rawLine.trim();

        if (!line) {
            consecutiveBlanks++;
            continue;
        }

        // Flush accumulated blank lines
        if (consecutiveBlanks === 1) {
            html += '<div class="song-spacer"></div>\n';
        } else if (consecutiveBlanks >= 2) {
            html += '<div class="song-section-break"></div>\n';
        }
        consecutiveBlanks = 0;

        // ----- or more dashes → visual divider
        if (/^-{3,}$/.test(line)) {
            html += '<hr class="song-divider">\n';
            continue;
        }

        html += `<div class="lyric-line">${escapeHtml(line)}</div>\n`;
    }

    return html;
}

// ===== YouTube Helper =====

function extractYouTubeId(url) {
    if (!url) return null;
    const match = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([^&\s]+)/);
    return match ? match[1] : null;
}

function renderYouTubeEmbed(url, title) {
    const videoId = extractYouTubeId(url);
    if (!videoId) return '';
    return `<div id="youtube-embed" class="video-container">
                    <iframe width="100%" height="315"
                        src="https://www.youtube.com/embed/${videoId}"
                        frameborder="0" allowfullscreen loading="lazy"
                        title="${escapeHtml(title || 'Song')} - Video Tutorial">
                    </iframe>
                </div>`;
}

// ===== Song Card Generator =====

function renderSongCard(song) {
    const titleMl = song.title_ml ? `<span class="lang-ml">${escapeHtml(song.title_ml)}</span>` : '';
    const artistMl = song.artist_ml ? `<span class="lang-ml">${escapeHtml(song.artist_ml)}</span>` : '';
    return `<div class="song-card">
                    <h3><span class="lang-en">${escapeHtml(song.title)}</span>${titleMl}</h3>
                    <p class="artist"><span class="lang-en">${escapeHtml(song.artist || 'Unknown Artist')}</span>${artistMl}</p>
                    <div class="song-card-meta">
                        <span class="meta-badge">${escapeHtml(song.category || 'General')}</span>
                        ${song.key ? `<span class="meta-badge meta-key">Key: ${escapeHtml(song.key)}</span>` : ''}
                        ${song.time ? `<span class="meta-badge meta-time">${escapeHtml(song.time)}</span>` : ''}
                    </div>
                    <div class="song-card-actions">
                        <a href="/songs/${song.id}/" class="btn">View Chords</a>
                        <a href="/lyrics/${song.id}/" class="btn btn-secondary">Lyrics</a>
                    </div>
                </div>`;
}

// ===== Template Loader =====

function loadTemplates() {
    const read = (relPath) => fs.readFileSync(path.join(ROOT, 'templates', relPath), 'utf-8');
    return {
        partials: {
            head: read('partials/head.html'),
            header: read('partials/header.html'),
            footer: read('partials/footer.html'),
            donate: read('partials/donate.html'),
            donateSimple: read('partials/donate-simple.html'),
        },
        songPage: read('song-page.html'),
        lyricsPage: read('lyrics-page.html'),
        categoryPage: read('category-page.html'),
        artistPage: read('artist-page.html'),
        progressionPage: read('progression-page.html'),
        chordsPage: read('chords-page.html'),
        libraryPage: read('library-page.html'),
    };
}

function fillPartials(template, partials, donateOverride) {
    return template
        .replace('{{HEADER}}', partials.header)
        .replace('{{FOOTER}}', partials.footer)
        .replace('{{DONATE}}', donateOverride || partials.donate);
}

function fillHead(template, partials, headVars) {
    let head = partials.head;
    for (const [key, value] of Object.entries(headVars)) {
        head = head.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'g'), value);
    }
    return template.replace('{{HEAD}}', head);
}

function mlExtraHead(canonicalUrl) {
    return `<meta property="og:locale:alternate" content="ml_IN">`;
}

// ===== Song Page Generator =====

function generateSongPage(song, body, templates) {
    const { partials, songPage } = templates;
    const songTitle = song.fullTitle;
    const artist = song.artist || 'Traditional';
    const category = song.category || '';
    const key = song.key || 'C';
    const time = song.time || '4/4';
    const canonicalUrl = `${BASE_URL}/songs/${song.id}/`;

    const pageTitle = `${songTitle} Chords for Keyboard & Guitar - ${artist} | Swaram`;
    const pageDesc = `Free ${songTitle} keyboard and guitar chord chart. ${artist} - Malayalam Christian ${category ? category + ' ' : ''}song with chord progression, lyrics, and video tutorial.`;
    const titleMl = song.title_ml || '';
    const mlKw = titleMl ? `, ${titleMl}, ${titleMl} കോർഡ്, ${titleMl} ഗിറ്റാർ, ${titleMl} കീബോർഡ്` : '';
    const keywords = `${songTitle} chords, ${songTitle} keyboard chords, ${songTitle} guitar chords, ${artist} chords, Malayalam Christian song chords, ${category} song chords${mlKw}`;

    const sdObj = {
        "@context": "https://schema.org",
        "@type": "MusicComposition",
        "name": songTitle,
        "composer": { "@type": artist.toLowerCase().includes('traditional') ? "Organization" : "Person", "name": artist },
        "musicalKey": key,
        "inLanguage": ["en", "ml"],
        "url": canonicalUrl,
        "description": pageDesc,
        "genre": category,
        "isPartOf": {
            "@type": "WebSite",
            "name": "Swaram",
            "url": `${BASE_URL}/`
        }
    };
    if (song.title_ml) sdObj.alternateName = song.title_ml;
    if (song.artist_ml) sdObj.composer.alternateName = song.artist_ml;

    const breadcrumbObj = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            { "@type": "ListItem", "position": 1, "name": "Home", "item": `${BASE_URL}/` },
            { "@type": "ListItem", "position": 2, "name": "Songs", "item": `${BASE_URL}/songs.html` },
            { "@type": "ListItem", "position": 3, "name": songTitle, "item": canonicalUrl }
        ]
    };

    // VideoObject for YouTube embeds (helps Google index video rich results)
    const videoId = extractYouTubeId(song.youtube);
    let videoSd = '';
    if (videoId) {
        const videoObj = {
            "@context": "https://schema.org",
            "@type": "VideoObject",
            "name": `${songTitle} - Chords & Tutorial`,
            "description": `Watch and play along with chords for ${songTitle} by ${artist}. Guitar and keyboard chord chart.`,
            "thumbnailUrl": `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
            "embedUrl": `https://www.youtube.com/embed/${videoId}`,
            "uploadDate": "2026-01-01T00:00:00+05:30",
            "publisher": { "@type": "Organization", "name": "Swaram", "url": `${BASE_URL}/` }
        };
        videoSd = '\n    </script>\n\n    <script type="application/ld+json">\n    ' + JSON.stringify(videoObj, null, 2);
    }

    const structuredData = JSON.stringify(sdObj, null, 2) + '\n    </script>\n\n    <script type="application/ld+json">\n    ' + JSON.stringify(breadcrumbObj, null, 2) + videoSd;

    // Build meta bar
    let metaBar = '';
    if (key) metaBar += `<span class="meta-pill meta-pill-key"><span class="meta-label">Key</span> <span id="current-key">${escapeHtml(key)}</span></span>`;
    if (time) metaBar += `<span class="meta-pill meta-pill-time"><span class="meta-label">Time</span> ${escapeHtml(time)}</span>`;
    if (category) metaBar += `<span class="meta-pill"><span class="meta-label">Genre</span> ${escapeHtml(category)}</span>`;

    // YouTube embed
    const youtubeEmbed = song.youtube ? renderYouTubeEmbed(song.youtube, songTitle) : '';

    // Category & artist links
    const categorySlug = category ? slugify(category) : '';
    const artistSlug = slugify(artist);
    const categoryLink = categorySlug ? `<a href="/category/${categorySlug}/" class="song-nav-tag">More ${escapeHtml(category)} songs</a>` : '';
    const artistLink = `<a href="/artist/${artistSlug}/" class="song-nav-tag">More by ${escapeHtml(artist)}</a>`;
    const lyricsLink = `<a href="/lyrics/${song.id}/" class="song-nav-tag">View Lyrics Only</a>`;

    // Chord content
    const chordContent = formatChordContentHTML(body);

    // Assemble
    let page = songPage;
    page = fillHead(page, partials, {
        TITLE: escapeHtml(pageTitle),
        DESCRIPTION: escapeHtml(pageDesc),
        KEYWORDS: escapeHtml(keywords),
        CANONICAL_URL: canonicalUrl,
        OG_TITLE: escapeHtml(pageTitle),
        OG_DESCRIPTION: escapeHtml(pageDesc),
        OG_URL: canonicalUrl,
        TWITTER_TITLE: escapeHtml(pageTitle),
        TWITTER_DESCRIPTION: escapeHtml(pageDesc),
        EXTRA_HEAD: mlExtraHead(canonicalUrl),
    });
    page = fillPartials(page, partials);
    page = page
        .replace(/\{\{SONG_TITLE\}\}/g, escapeHtml(songTitle))
        .replace(/\{\{ARTIST\}\}/g, escapeHtml(artist))
        .replace(/\{\{KEY\}\}/g, escapeHtml(key))
        .replace(/\{\{TIME\}\}/g, escapeHtml(time))
        .replace('{{META_BAR}}', metaBar)
        .replace('{{CHORD_CONTENT}}', chordContent)
        .replace('{{YOUTUBE_EMBED}}', youtubeEmbed)
        .replace('{{CATEGORY_LINK}}', categoryLink)
        .replace('{{ARTIST_LINK}}', artistLink)
        .replace('{{LYRICS_LINK}}', lyricsLink)
        .replace('{{STRUCTURED_DATA}}', structuredData)
        .replace(/\{\{SONG_ID\}\}/g, song.id);

    const outDir = path.join(ROOT, 'songs', song.id);
    mkdirp(outDir);
    fs.writeFileSync(path.join(outDir, 'index.html'), page);
}

// ===== Lyrics Page Generator =====

function generateLyricsPage(song, body, templates) {
    const { partials, lyricsPage } = templates;
    const songTitle = song.fullTitle;
    const artist = song.artist || 'Traditional';
    const category = song.category || '';
    const canonicalUrl = `${BASE_URL}/lyrics/${song.id}/`;

    const pageTitle = `${songTitle} Lyrics - Malayalam Christian Song | Swaram`;
    const pageDesc = `Read the lyrics of ${songTitle} by ${artist}. Malayalam Christian ${category ? category + ' ' : ''}song lyrics.`;
    const titleMl = song.title_ml || '';
    const mlKw = titleMl ? `, ${titleMl}, ${titleMl} വരികൾ` : '';
    const keywords = `${songTitle} lyrics, ${songTitle} Malayalam lyrics, ${artist} song lyrics, Malayalam Christian song lyrics${mlKw}`;

    const sdObj = {
        "@context": "https://schema.org",
        "@type": "CreativeWork",
        "name": `${songTitle} - Lyrics`,
        "author": { "@type": artist.toLowerCase().includes('traditional') ? "Organization" : "Person", "name": artist },
        "inLanguage": ["en", "ml"],
        "url": canonicalUrl,
        "description": pageDesc,
        "isPartOf": {
            "@type": "WebSite",
            "name": "Swaram",
            "url": `${BASE_URL}/`
        }
    };
    if (song.title_ml) sdObj.alternateName = `${song.title_ml} - വരികൾ`;
    if (song.artist_ml) sdObj.author.alternateName = song.artist_ml;

    const breadcrumbObj = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            { "@type": "ListItem", "position": 1, "name": "Home", "item": `${BASE_URL}/` },
            { "@type": "ListItem", "position": 2, "name": "Songs", "item": `${BASE_URL}/songs.html` },
            { "@type": "ListItem", "position": 3, "name": `${songTitle} Lyrics`, "item": canonicalUrl }
        ]
    };

    const structuredData = JSON.stringify(sdObj, null, 2) + '\n    </script>\n\n    <script type="application/ld+json">\n    ' + JSON.stringify(breadcrumbObj, null, 2);

    const enLyrics = stripChordsFromContent(body);
    const mlLyrics = formatMalayalamLyrics(song.id);

    // If Malayalam lyrics exist, wrap both in language containers
    let lyricsContent;
    if (mlLyrics) {
        lyricsContent = `<div class="lang-en">\n${enLyrics}</div>\n<div class="lang-ml">\n${mlLyrics}</div>`;
    } else {
        lyricsContent = enLyrics;
    }

    const youtubeEmbed = song.youtube ? renderYouTubeEmbed(song.youtube, songTitle) : '';

    let page = lyricsPage;
    page = fillHead(page, partials, {
        TITLE: escapeHtml(pageTitle),
        DESCRIPTION: escapeHtml(pageDesc),
        KEYWORDS: escapeHtml(keywords),
        CANONICAL_URL: canonicalUrl,
        OG_TITLE: escapeHtml(pageTitle),
        OG_DESCRIPTION: escapeHtml(pageDesc),
        OG_URL: canonicalUrl,
        TWITTER_TITLE: escapeHtml(pageTitle),
        TWITTER_DESCRIPTION: escapeHtml(pageDesc),
        EXTRA_HEAD: mlExtraHead(canonicalUrl),
    });
    page = fillPartials(page, partials);
    page = page
        .replace(/\{\{SONG_TITLE\}\}/g, escapeHtml(songTitle))
        .replace(/\{\{SONG_TITLE_ML\}\}/g, song.title_ml ? escapeHtml(song.title_ml) : '')
        .replace(/\{\{ARTIST\}\}/g, escapeHtml(artist))
        .replace(/\{\{ARTIST_ML\}\}/g, song.artist_ml ? escapeHtml(song.artist_ml) : '')
        .replace(/\{\{SONG_ID\}\}/g, song.id)
        .replace('{{LYRICS_CONTENT}}', lyricsContent)
        .replace('{{YOUTUBE_EMBED}}', youtubeEmbed)
        .replace('{{STRUCTURED_DATA}}', structuredData);

    const outDir = path.join(ROOT, 'lyrics', song.id);
    mkdirp(outDir);
    fs.writeFileSync(path.join(outDir, 'index.html'), page);
}

// ===== Category Page Generator =====

function generateCategoryPage(categoryName, songs, allCategories, templates) {
    const { partials, categoryPage } = templates;
    const slug = slugify(categoryName);
    const canonicalUrl = `${BASE_URL}/category/${slug}/`;

    const pageTitle = `${categoryName} Song Chords - Malayalam Christian Songs | Swaram`;
    const pageDesc = `Browse chord charts for Malayalam Christian ${categoryName} songs. Free keyboard and guitar chords for ${categoryName} songs with video tutorials.`;
    const categoryMl = songs[0]?.category_ml || '';
    const mlKw = categoryMl ? `, ${categoryMl}, ${categoryMl} കോർഡ്, ${categoryMl} ഗാനങ്ങൾ` : '';
    const keywords = `${categoryName} chords, Malayalam ${categoryName} song chords, Christian ${categoryName} songs keyboard, ${categoryName} guitar chords${mlKw}`;

    const sdObj = {
        "@context": "https://schema.org",
        "@type": "CollectionPage",
        "name": pageTitle,
        "description": pageDesc,
        "url": canonicalUrl,
        "inLanguage": ["en", "ml"],
        "numberOfItems": songs.length,
        "isPartOf": {
            "@type": "WebSite",
            "name": "Swaram",
            "url": `${BASE_URL}/`
        }
    };
    if (categoryMl) sdObj.alternateName = `${categoryMl} ഗാന കോർഡുകൾ`;

    const breadcrumbObj = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            { "@type": "ListItem", "position": 1, "name": "Home", "item": `${BASE_URL}/` },
            { "@type": "ListItem", "position": 2, "name": "Songs", "item": `${BASE_URL}/songs.html` },
            { "@type": "ListItem", "position": 3, "name": categoryName, "item": canonicalUrl }
        ]
    };

    const structuredData = JSON.stringify(sdObj, null, 2) + '\n    </script>\n\n    <script type="application/ld+json">\n    ' + JSON.stringify(breadcrumbObj, null, 2);

    const songCards = songs.map(renderSongCard).join('\n');

    // Other category links
    const otherCategories = allCategories
        .filter(c => c !== categoryName)
        .map(c => `<a href="/category/${slugify(c)}/" class="category-tag">${escapeHtml(c)}</a>`)
        .join('\n');

    let page = categoryPage;
    page = fillHead(page, partials, {
        TITLE: escapeHtml(pageTitle),
        DESCRIPTION: escapeHtml(pageDesc),
        KEYWORDS: escapeHtml(keywords),
        CANONICAL_URL: canonicalUrl,
        OG_TITLE: escapeHtml(pageTitle),
        OG_DESCRIPTION: escapeHtml(pageDesc),
        OG_URL: canonicalUrl,
        TWITTER_TITLE: escapeHtml(pageTitle),
        TWITTER_DESCRIPTION: escapeHtml(pageDesc),
        EXTRA_HEAD: mlExtraHead(canonicalUrl),
    });
    page = fillPartials(page, partials);
    page = page
        .replace(/\{\{CATEGORY_NAME\}\}/g, escapeHtml(categoryName))
        .replace('{{SONG_CARDS}}', songCards)
        .replace('{{OTHER_CATEGORIES}}', otherCategories)
        .replace('{{STRUCTURED_DATA}}', structuredData);

    const outDir = path.join(ROOT, 'category', slug);
    mkdirp(outDir);
    fs.writeFileSync(path.join(outDir, 'index.html'), page);
}

// ===== Artist Page Generator =====

function generateArtistPage(artistName, songs, templates) {
    const { partials, artistPage } = templates;
    const slug = slugify(artistName);
    const canonicalUrl = `${BASE_URL}/artist/${slug}/`;

    const pageTitle = `${artistName} - Malayalam Christian Song Chords | Swaram`;
    const pageDesc = `Chord charts for songs by ${artistName}. Free keyboard and guitar chords for Malayalam Christian devotional songs.`;
    const artistMl = songs[0]?.artist_ml || '';
    const mlKw = artistMl ? `, ${artistMl}, ${artistMl} കോർഡ്` : '';
    const keywords = `${artistName} chords, ${artistName} songs chords, ${artistName} Malayalam Christian songs${mlKw}`;

    const sdObj = {
        "@context": "https://schema.org",
        "@type": "MusicGroup",
        "name": artistName,
        "url": canonicalUrl,
        "description": pageDesc
    };
    if (artistMl) sdObj.alternateName = artistMl;

    const breadcrumbObj = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            { "@type": "ListItem", "position": 1, "name": "Home", "item": `${BASE_URL}/` },
            { "@type": "ListItem", "position": 2, "name": artistName, "item": canonicalUrl }
        ]
    };

    const structuredData = JSON.stringify(sdObj, null, 2) + '\n    </script>\n\n    <script type="application/ld+json">\n    ' + JSON.stringify(breadcrumbObj, null, 2);

    const songCards = songs.map(renderSongCard).join('\n');

    let page = artistPage;
    page = fillHead(page, partials, {
        TITLE: escapeHtml(pageTitle),
        DESCRIPTION: escapeHtml(pageDesc),
        KEYWORDS: escapeHtml(keywords),
        CANONICAL_URL: canonicalUrl,
        OG_TITLE: escapeHtml(pageTitle),
        OG_DESCRIPTION: escapeHtml(pageDesc),
        OG_URL: canonicalUrl,
        TWITTER_TITLE: escapeHtml(pageTitle),
        TWITTER_DESCRIPTION: escapeHtml(pageDesc),
        EXTRA_HEAD: mlExtraHead(canonicalUrl),
    });
    page = fillPartials(page, partials);
    page = page
        .replace(/\{\{ARTIST_NAME\}\}/g, escapeHtml(artistName))
        .replace('{{SONG_CARDS}}', songCards)
        .replace('{{STRUCTURED_DATA}}', structuredData);

    const outDir = path.join(ROOT, 'artist', slug);
    mkdirp(outDir);
    fs.writeFileSync(path.join(outDir, 'index.html'), page);
}

// ===== Chord Progression Page Generator =====

const PROG_NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const PROG_FLAT_DISPLAY = { 'C#': 'Db', 'D#': 'Eb', 'F#': 'Gb', 'G#': 'Ab', 'A#': 'Bb' };
const PROG_INTERVALS = {
    '':     [0, 4, 7],
    'm':    [0, 3, 7],
    'dim':  [0, 3, 6],
};
const PROG_MAJOR = [
    { semitones: 0,  quality: '',    label: 'I' },
    { semitones: 2,  quality: 'm',   label: 'ii' },
    { semitones: 4,  quality: 'm',   label: 'iii' },
    { semitones: 5,  quality: '',    label: 'IV' },
    { semitones: 7,  quality: '',    label: 'V' },
    { semitones: 9,  quality: 'm',   label: 'vi' },
    { semitones: 11, quality: 'dim', label: 'vii\u00B0' },
];
const PROG_MINOR = [
    { semitones: 0,  quality: 'm',   label: 'i' },
    { semitones: 2,  quality: 'dim', label: 'ii\u00B0' },
    { semitones: 3,  quality: '',    label: 'III' },
    { semitones: 5,  quality: 'm',   label: 'iv' },
    { semitones: 7,  quality: 'm',   label: 'v' },
    { semitones: 8,  quality: '',    label: 'VI' },
    { semitones: 10, quality: '',    label: 'VII' },
];
const PROG_PRESETS_MAJOR = [
    { name: 'Pop',          degrees: [0, 4, 5, 3], label: 'I \u2013 V \u2013 vi \u2013 IV' },
    { name: 'Rock',         degrees: [0, 3, 4],    label: 'I \u2013 IV \u2013 V' },
    { name: '50s',          degrees: [0, 5, 3, 4], label: 'I \u2013 vi \u2013 IV \u2013 V' },
    { name: 'Axis',         degrees: [5, 3, 0, 4], label: 'vi \u2013 IV \u2013 I \u2013 V' },
    { name: 'Jazz ii-V-I',  degrees: [1, 4, 0],    label: 'ii \u2013 V \u2013 I' },
];
const PROG_PRESETS_MINOR = [
    { name: 'Minor Pop',    degrees: [0, 5, 2, 6], label: 'i \u2013 VI \u2013 III \u2013 VII' },
    { name: 'Andalusian',   degrees: [0, 6, 5, 4], label: 'i \u2013 VII \u2013 VI \u2013 V' },
    { name: 'Minor Blues',  degrees: [0, 3, 4],    label: 'i \u2013 iv \u2013 v' },
];

function progGetDiatonic(rootNote, mode) {
    const scale = mode === 'minor' ? PROG_MINOR : PROG_MAJOR;
    const rootIdx = PROG_NOTES.indexOf(rootNote);
    return scale.map(deg => {
        const noteIdx = (rootIdx + deg.semitones) % 12;
        const note = PROG_NOTES[noteIdx];
        const displayNote = PROG_FLAT_DISPLAY[note] || note;
        return {
            name: note + deg.quality,
            displayName: displayNote + deg.quality,
            degree: deg.label,
        };
    });
}

function progKeySlug(root, mode) {
    let display = PROG_FLAT_DISPLAY[root] || root;
    display = display.toLowerCase().replace('#', '-sharp');
    return 'key-of-' + display + (mode === 'minor' ? '-minor' : '');
}

function progKeyDisplay(root, mode) {
    const display = PROG_FLAT_DISPLAY[root] || root;
    return display + (mode === 'minor' ? ' Minor' : ' Major');
}

function generateProgressionPages(templates) {
    const { partials, progressionPage } = templates;

    // Build list of all 24 keys
    const allKeys = [];
    for (const note of PROG_NOTES) {
        allKeys.push({ root: note, mode: 'major' });
    }
    for (const note of PROG_NOTES) {
        allKeys.push({ root: note, mode: 'minor' });
    }

    for (const keyInfo of allKeys) {
        const { root, mode } = keyInfo;
        const keyDisplay = progKeyDisplay(root, mode);
        const keySlug = progKeySlug(root, mode);
        const canonicalUrl = `${BASE_URL}/chord-progressions/${keySlug}/`;

        const pageTitle = `Chord Progressions in ${keyDisplay} \u2014 Diatonic Chords & Common Patterns | Swaram`;
        const pageDesc = `All diatonic chords and common chord progressions in the key of ${keyDisplay}. Free guitar and keyboard chord diagrams for songwriting and practice.`;
        const keywords = `chord progressions in ${keyDisplay}, ${keyDisplay} chords, diatonic chords ${keyDisplay}, chords in key of ${PROG_FLAT_DISPLAY[root] || root}, ${keyDisplay} chord chart, songwriting chords ${keyDisplay}`;

        // Schema.org
        const diatonic = progGetDiatonic(root, mode);
        const sdObj = {
            "@context": "https://schema.org",
            "@type": "WebPage",
            "name": `Chord Progressions in ${keyDisplay}`,
            "description": pageDesc,
            "url": canonicalUrl,
            "isPartOf": {
                "@type": "WebSite",
                "name": "Swaram",
                "url": `${BASE_URL}/`
            }
        };
        const breadcrumbObj = {
            "@context": "https://schema.org",
            "@type": "BreadcrumbList",
            "itemListElement": [
                { "@type": "ListItem", "position": 1, "name": "Home", "item": `${BASE_URL}/` },
                { "@type": "ListItem", "position": 2, "name": "Chord Progressions", "item": `${BASE_URL}/chord-progressions.html` },
                { "@type": "ListItem", "position": 3, "name": keyDisplay, "item": canonicalUrl }
            ]
        };
        const structuredData = JSON.stringify(sdObj, null, 2) + '\n    </script>\n\n    <script type="application/ld+json">\n    ' + JSON.stringify(breadcrumbObj, null, 2);

        // Diatonic chord cards
        const diatonicHtml = diatonic.map(chord =>
            `<div class="diatonic-card">` +
            `<span class="diatonic-degree">${chord.degree}</span>` +
            `<span class="diatonic-name">${escapeHtml(chord.displayName)}</span>` +
            `</div>`
        ).join('\n                    ');

        // Preset progressions
        const presets = mode === 'minor' ? PROG_PRESETS_MINOR : PROG_PRESETS_MAJOR;
        const presetsHtml = presets.map(preset => {
            const chordNames = preset.degrees.map(idx => diatonic[idx].displayName).join(' \u2192 ');
            return `<div class="preset-card">` +
                `<span class="preset-card-name">${escapeHtml(preset.name)}</span>` +
                `<span class="preset-card-chords">${preset.label} (${escapeHtml(chordNames)})</span>` +
                `</div>`;
        }).join('\n                    ');

        // Other key links
        const otherKeysHtml = allKeys
            .filter(k => !(k.root === root && k.mode === mode))
            .map(k => {
                const d = progKeyDisplay(k.root, k.mode);
                const s = progKeySlug(k.root, k.mode);
                return `<a href="/chord-progressions/${s}/">${escapeHtml(d)}</a>`;
            })
            .join('\n                    ');

        let page = progressionPage;
        page = fillHead(page, partials, {
            TITLE: escapeHtml(pageTitle),
            DESCRIPTION: escapeHtml(pageDesc),
            KEYWORDS: escapeHtml(keywords),
            CANONICAL_URL: canonicalUrl,
            OG_TITLE: escapeHtml(pageTitle),
            OG_DESCRIPTION: escapeHtml(pageDesc),
            OG_URL: canonicalUrl,
            TWITTER_TITLE: escapeHtml(pageTitle),
            TWITTER_DESCRIPTION: escapeHtml(pageDesc),
            EXTRA_HEAD: '',
        });
        page = fillPartials(page, partials);
        page = page
            .replace(/\{\{KEY_DISPLAY\}\}/g, escapeHtml(keyDisplay))
            .replace('{{DIATONIC_CHORDS}}', diatonicHtml)
            .replace('{{COMMON_PROGRESSIONS}}', presetsHtml)
            .replace('{{OTHER_KEYS}}', otherKeysHtml)
            .replace('{{STRUCTURED_DATA}}', structuredData);

        const outDir = path.join(ROOT, 'chord-progressions', keySlug);
        mkdirp(outDir);
        fs.writeFileSync(path.join(outDir, 'index.html'), page);
    }

    return allKeys;
}

// ===== Sitemap Generator =====

function escapeXml(str) {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&apos;').replace(/"/g, '&quot;');
}

function isValidSitemapUrl(url) {
    return typeof url === 'string' && url.startsWith('https://') && !url.includes(' ') && !/[<>"{}|\\^`]/.test(url);
}

function buildUrlset(entries) {
    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
    for (const e of entries) {
        xml += `  <url>\n`;
        xml += `    <loc>${escapeXml(e.loc)}</loc>\n`;
        xml += `    <lastmod>${e.lastmod}</lastmod>\n`;
        xml += `  </url>\n`;
    }
    xml += '</urlset>\n';
    return xml;
}

function generateSitemap(songs, categories, artists, progressionKeys, aiChordPages, libraryPages) {
    // Clean up stale sub-sitemaps from previous builds
    const staleSitemaps = fs.readdirSync(ROOT)
        .filter(f => f.startsWith('sitemap-') && f.endsWith('.xml'));
    for (const f of staleSitemaps) {
        fs.unlinkSync(path.join(ROOT, f));
    }

    const gitDateCache = {};
    function getLastmod(filePath) {
        if (gitDateCache[filePath]) return gitDateCache[filePath];
        try {
            const result = execSync(
                `git log -1 --format=%aI -- "${filePath}"`,
                { cwd: ROOT, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
            ).trim();
            const date = result ? result.split('T')[0] : today;
            gitDateCache[filePath] = date;
            return date;
        } catch {
            return today;
        }
    }

    // --- Segment: static pages ---
    const pagesEntries = [
        { loc: '/', file: 'index.html' },
        { loc: '/songs.html', file: 'songs.html' },
        { loc: '/chord-finder.html', file: 'chord-finder.html' },
        { loc: '/vocal-remover.html', file: 'vocal-remover.html' },
        { loc: '/chord-identifier.html', file: 'chord-identifier.html' },
        { loc: '/chord-progressions.html', file: 'chord-progressions.html' },
        { loc: '/request.html', file: 'request.html' },
        { loc: '/privacy-policy.html', file: 'privacy-policy.html' },
    ].map(p => ({
        loc: `${BASE_URL}${p.loc}`,
        lastmod: getLastmod(p.file),
    }));

    // --- Segment: song pages ---
    const songsEntries = songs.map(song => ({
        loc: `${BASE_URL}/songs/${song.id}/`,
        lastmod: getLastmod(`songs/${song.file || song.id + '.md'}`),
    }));

    // --- Segment: lyrics pages ---
    const lyricsEntries = songs.map(song => ({
        loc: `${BASE_URL}/lyrics/${song.id}/`,
        lastmod: getLastmod(`songs/${song.file || song.id + '.md'}`),
    }));

    // --- Segment: category pages ---
    const categoryEntries = categories.map(cat => {
        const catSongs = songs.filter(s => s.category === cat);
        const latestSongDate = catSongs.reduce((max, s) => {
            const d = getLastmod(`songs/${s.file || s.id + '.md'}`);
            return d > max ? d : max;
        }, '2026-01-01');
        return {
            loc: `${BASE_URL}/category/${slugify(cat)}/`,
            lastmod: latestSongDate,
        };
    });

    // --- Segment: artist pages ---
    const artistEntries = artists.map(artist => {
        const artistSongs = songs.filter(s => s.artist === artist);
        const latestSongDate = artistSongs.reduce((max, s) => {
            const d = getLastmod(`songs/${s.file || s.id + '.md'}`);
            return d > max ? d : max;
        }, '2026-01-01');
        return {
            loc: `${BASE_URL}/artist/${slugify(artist)}/`,
            lastmod: latestSongDate,
        };
    });

    // --- Segment: chord progression pages ---
    const progressionEntries = (progressionKeys || []).map(keyInfo => ({
        loc: `${BASE_URL}/chord-progressions/${progKeySlug(keyInfo.root, keyInfo.mode)}/`,
        lastmod: getLastmod('chord-progressions.html'),
    }));

    // --- Segment: AI chord pages ---
    const chordEntries = (aiChordPages || []).map(entry => {
        const createdDate = entry.created_at ? entry.created_at.split('T')[0] : '2026-01-01';
        return {
            loc: `${BASE_URL}/chords/${entry.slug}/`,
            lastmod: createdDate,
        };
    });

    // Split chord entries by age for temporal sitemap segments
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString().split('T')[0];
    const ninetyDaysAgo = new Date(Date.now() - 90 * 86400000).toISOString().split('T')[0];
    const newChordEntries = chordEntries.filter(e => e.lastmod >= thirtyDaysAgo);
    const recentChordEntries = chordEntries.filter(e => e.lastmod < thirtyDaysAgo && e.lastmod >= ninetyDaysAgo);
    const archiveChordEntries = chordEntries.filter(e => e.lastmod < ninetyDaysAgo);

    // Write individual sitemap files and collect index entries
    const segments = [
        { file: 'sitemap-pages.xml', entries: pagesEntries },
        { file: 'sitemap-songs.xml', entries: songsEntries },
        { file: 'sitemap-lyrics.xml', entries: lyricsEntries },
        { file: 'sitemap-categories.xml', entries: categoryEntries },
        { file: 'sitemap-artists.xml', entries: artistEntries },
        { file: 'sitemap-progressions.xml', entries: progressionEntries },
        { file: 'sitemap-library.xml', entries: libraryPages || [] },
        { file: 'sitemap-chords-new.xml', entries: newChordEntries },
        { file: 'sitemap-chords-recent.xml', entries: recentChordEntries },
        { file: 'sitemap-chords-archive.xml', entries: archiveChordEntries },
    ];

    const indexEntries = [];
    for (const seg of segments) {
        if (seg.entries.length === 0) continue;
        // Filter out entries with invalid URLs
        const validEntries = seg.entries.filter(e => {
            if (!isValidSitemapUrl(e.loc)) {
                console.warn(`⚠ Skipping invalid sitemap URL in ${seg.file}: ${e.loc}`);
                return false;
            }
            return true;
        });
        if (validEntries.length === 0) continue;
        fs.writeFileSync(path.join(ROOT, seg.file), buildUrlset(validEntries));
        // Use the most recent lastmod from the segment's entries
        const latestMod = validEntries.reduce((max, e) => e.lastmod > max ? e.lastmod : max, validEntries[0].lastmod);
        indexEntries.push({ file: seg.file, lastmod: latestMod });
    }

    // Write sitemap index
    let idx = '<?xml version="1.0" encoding="UTF-8"?>\n';
    idx += '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
    for (const entry of indexEntries) {
        idx += `  <sitemap>\n`;
        idx += `    <loc>${escapeXml(BASE_URL + '/' + entry.file)}</loc>\n`;
        idx += `    <lastmod>${entry.lastmod}</lastmod>\n`;
        idx += `  </sitemap>\n`;
    }
    idx += '</sitemapindex>\n';
    fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), idx);
}

function validateSitemaps() {
    const sitemapFiles = fs.readdirSync(ROOT).filter(f => f.startsWith('sitemap') && f.endsWith('.xml'));
    let allValid = true;
    for (const file of sitemapFiles) {
        const filePath = path.join(ROOT, file);
        const content = fs.readFileSync(filePath, 'utf-8');
        const errors = [];
        if (!content.startsWith('<?xml version="1.0" encoding="UTF-8"?>')) {
            errors.push('Missing or malformed XML declaration');
        }
        if (file === 'sitemap.xml') {
            if (!content.includes('<sitemapindex')) errors.push('Missing <sitemapindex> tag');
            if (!content.includes('</sitemapindex>')) errors.push('Missing </sitemapindex> closing tag');
        } else {
            if (!content.includes('<urlset')) errors.push('Missing <urlset> tag');
            if (!content.includes('</urlset>')) errors.push('Missing </urlset> closing tag');
        }
        // Check for bare & (not &amp; &lt; &gt; &apos; &quot;)
        const bareAmpersand = content.match(/&(?!amp;|lt;|gt;|apos;|quot;|#\d+;|#x[0-9a-fA-F]+;)/g);
        if (bareAmpersand) {
            errors.push(`Found ${bareAmpersand.length} unescaped '&' character(s)`);
        }
        const locUrls = content.match(/<loc>(.*?)<\/loc>/g) || [];
        const urlCount = locUrls.length;
        if (urlCount === 0 && file !== 'sitemap.xml') {
            errors.push('No <loc> entries found');
        }
        if (errors.length > 0) {
            console.error(`✗ ${file}: ${errors.join('; ')}`);
            allValid = false;
        } else {
            console.log(`✓ ${file} — valid (${urlCount} URLs)`);
        }
    }

    // Cross-reference: disk files must match index references bidirectionally
    const indexContent = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf-8');
    const referencedFiles = (indexContent.match(/<loc>[^<]+<\/loc>/g) || [])
        .map(m => m.replace(/<\/?loc>/g, ''))
        .map(url => url.split('/').pop());
    const diskSubSitemaps = sitemapFiles.filter(f => f !== 'sitemap.xml');

    for (const f of diskSubSitemaps) {
        if (!referencedFiles.includes(f)) {
            console.error(`✗ ${f} exists on disk but is NOT referenced in sitemap.xml`);
            allValid = false;
        }
    }
    for (const f of referencedFiles) {
        if (!diskSubSitemaps.includes(f)) {
            console.error(`✗ ${f} is referenced in sitemap.xml but does NOT exist on disk`);
            allValid = false;
        }
    }

    if (!allValid) {
        console.error('\n✗ Sitemap validation failed! Fix errors above before deploying.');
        process.exitCode = 1;
    }
    return allValid;
}


function generateRSSFeed(songs, aiChordPages) {
    const MAX_ITEMS = 50;
    const items = [];

    // AI chord pages (sorted by created_at desc from Supabase)
    if (aiChordPages) {
        for (const entry of aiChordPages) {
            if (!entry.slug) continue;
            const uniqueChords = extractUniqueChords(entry.chords);
            const chordList = uniqueChords.slice(0, 8).join(', ');
            items.push({
                title: `${entry.title || entry.slug} — ${entry.artist || 'Unknown'} Chords`,
                link: `${BASE_URL}/chords/${entry.slug}/`,
                description: `AI-detected chord progression for ${entry.title || entry.slug} by ${entry.artist || 'Unknown'}. Chords: ${chordList || 'N/A'}`,
                pubDate: entry.created_at ? new Date(entry.created_at).toUTCString() : new Date().toUTCString(),
            });
        }
    }

    // Curated songs
    for (const song of songs) {
        items.push({
            title: `${song.title} — ${song.artist} Chords`,
            link: `${BASE_URL}/songs/${song.id}/`,
            description: `Guitar and keyboard chords for ${song.title} by ${song.artist}. Key: ${song.key || 'N/A'}`,
            pubDate: new Date().toUTCString(),
        });
    }

    // Limit to newest items
    const feed = items.slice(0, MAX_ITEMS);

    let rss = '<?xml version="1.0" encoding="UTF-8"?>\n';
    rss += '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n';
    rss += '  <channel>\n';
    rss += '    <title>Swaram — AI Chord Finder</title>\n';
    rss += `    <link>${escapeXml(BASE_URL + '/')}</link>\n`;
    rss += '    <description>Free AI-powered chord detection for any song. Latest chord pages and updates.</description>\n';
    rss += '    <language>en</language>\n';
    rss += `    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>\n`;
    rss += `    <atom:link href="${escapeXml(BASE_URL + '/feed.xml')}" rel="self" type="application/rss+xml"/>\n`;
    rss += '    <atom:link href="https://pubsubhubbub.appspot.com/" rel="hub"/>\n';

    for (const item of feed) {
        rss += '    <item>\n';
        rss += `      <title>${escapeXml(item.title)}</title>\n`;
        rss += `      <link>${escapeXml(item.link)}</link>\n`;
        rss += `      <guid>${escapeXml(item.link)}</guid>\n`;
        rss += `      <description>${escapeXml(item.description)}</description>\n`;
        rss += `      <pubDate>${item.pubDate}</pubDate>\n`;
        rss += '    </item>\n';
    }

    rss += '  </channel>\n';
    rss += '</rss>\n';

    fs.writeFileSync(path.join(ROOT, 'feed.xml'), rss);
}

function generateLlmsTxt(aiChordPages) {
    const count = aiChordPages.length;
    const llmsShort = `# Swaram

> Swaram is a free AI-powered chord finder platform at ${BASE_URL}. Upload any audio file or paste a YouTube link to detect chord progressions instantly — any genre, any language, no signup required. Features ${count.toLocaleString()}+ AI-detected chord pages, a real-time chord identifier, and an interactive chord progression builder. Free alternative to Chordify with beginner mode, transpose, and capo suggestions.

## Tools

- [AI Chord Finder](${BASE_URL}/chord-finder.html): Upload MP3/WAV/FLAC or paste a YouTube link — AI detects chords, key, and timing in seconds
- [Free Vocal Remover and Karaoke Maker](${BASE_URL}/vocal-remover.html): Remove vocals with server-side AI, compare original and karaoke audio in sync, trim, and download 24-bit WAV. No signup; 30 MB and 8-minute upload limits; shared free CPU capacity limits apply.
- [Chord Identifier](${BASE_URL}/chord-identifier.html): Enter any chord name to see finger positions for guitar and keyboard with audio playback
- [Chord Progression Builder](${BASE_URL}/chord-progressions.html): Explore diatonic chords and common progressions in all 24 major and minor keys

## Chord Library

- [Song Library](${BASE_URL}/songs.html): ${count.toLocaleString()}+ AI-detected chord pages plus hand-curated Malayalam Christian devotional chords
- [Browse All Chords](${BASE_URL}/chords/browse.html): A-Z directory of all chord pages

## Key Differentiators

- Completely free — no subscriptions, no premium tiers, no usage limits
- No account or signup required
- Works for any song in any language (AI analyzes audio, not lyrics)
- YouTube chord detection — paste a link, no video download needed
- Beginner Mode with automatic chord simplification and capo suggestions
- 221 chord diagrams for guitar and keyboard
- Transpose to any key instantly
- Works entirely in the browser — no app download needed
- PWA with offline support
- Available in English and Malayalam
`;

    const llmsFull = `# Swaram — Free AI Chord Finder Platform

> Swaram is a free, browser-based AI chord finder at ${BASE_URL}. It lets musicians upload any audio file or paste a YouTube link to instantly detect chord progressions, key signature, and timing. The platform also includes a chord identifier, an interactive chord progression builder, and a library of ${count.toLocaleString()}+ AI-detected chord pages. No signup, no payment, no app download — everything runs in the browser. Supports MP3, WAV, M4A, OGG, FLAC, AAC, WMA, and WebM formats.

## AI Chord Finder

- **URL**: ${BASE_URL}/chord-finder.html
- **What it does**: Upload an audio file or paste a YouTube URL. The AI backend analyzes the audio and returns detected chords with timestamps, the song's key signature, and a visual chord timeline.
- **Supported formats**: MP3, WAV, M4A, OGG, FLAC, AAC, WMA, WebM
- **Key features**:
  - YouTube chord detection (paste link, no download needed)
  - Beginner Mode — automatically simplifies complex chords (e.g., Cmaj7 → C) and suggests capo positions
  - Difficulty rating (Easy, Moderate, Advanced)
  - Transpose to any key
  - Interactive chord timeline with audio playback
  - Guitar and keyboard chord diagrams for every detected chord
  - No signup or account required
  - No usage limits
  - Results in seconds

### How It Compares to Alternatives

| Feature | Swaram | Chordify | Chord AI | Ultimate Guitar |
|---------|--------|----------|----------|-----------------|
| Price | Free, no limits | $6.99/month for full features | $4.99/month | $5.99/month for Pro |
| Signup required | No | Yes | Yes | Yes |
| YouTube support | Yes | Yes | No | No |
| Audio file upload | Yes | Yes | Yes | No (tabs only) |
| Beginner mode | Yes (auto-simplify + capo) | No | No | No |
| Detection method | AI (audio analysis) | AI (audio analysis) | AI (audio analysis) | User-submitted tabs |
| Chord diagrams | Guitar + Keyboard | Guitar only | Guitar only | Guitar + some keyboard |
| Transpose | Yes | Premium only | Yes | Premium only |
| Works in browser | Yes | Yes | App required | Yes |

## Chord Identifier

- **URL**: ${BASE_URL}/chord-identifier.html
- **What it does**: Enter any chord name (e.g., "Am7", "Gsus4", "F#m") and see interactive finger position diagrams for both guitar and keyboard, with audio playback of the chord.
- **Covers**: 221 chords including major, minor, 7th, maj7, min7, sus2, sus4, dim, aug, add9, and slash chords.

## Free Vocal Remover and Karaoke Maker

- **URL**: ${BASE_URL}/vocal-remover.html
- **What it does**: Removes vocals from an uploaded song to create an audio-only instrumental backing track for karaoke and singing practice.
- **AI processing**: Single-model Demucs htdemucs with 25% overlap balances speed and quality on a shared free Hugging Face CPU server. Audio is uploaded; processing can take several minutes or longer depending on song length and load. There is no instant browser fallback or separate stem download.
- **Player**: Synchronized original and karaoke playback, independent mute and volume, waveform, seeking, and optional start/end trimming.
- **Formats and limits**: MP3, WAV, M4A, OGG, FLAC, AAC, WebM; 30 MB and 8 minutes. Browser decoding support varies.
- **Download**: Karaoke only, 24-bit PCM WAV. Trimming happens locally. No signup or payment; rate and server capacity limits apply.
- **Quality**: Results depend on the recording; vocal traces and instrumental artifacts can remain. No guarantee of perfect removal.

## Chord Progression Builder

- **URL**: ${BASE_URL}/chord-progressions.html
- **What it does**: Explore diatonic chords in all 24 major and minor keys. See common progressions (I-V-vi-IV, ii-V-I, etc.) with one-click playback. Each key has a dedicated page with scale degrees, chord qualities, and progression suggestions.
- **Key pages**: ${BASE_URL}/chord-progressions/key-of-c/, ${BASE_URL}/chord-progressions/key-of-g/, etc.

## Chord Library

- **URL**: ${BASE_URL}/songs.html
- **Size**: ${count.toLocaleString()}+ AI-detected chord pages, updated daily
- **Content**: Each chord page includes detected chords, key, timing, chord diagrams, and links to the original song
- **Niche collection**: Hand-curated Malayalam Christian devotional chord charts (Syro Malabar Holy Mass, Marian hymns, praise & worship)
- **Browse**: ${BASE_URL}/chords/browse.html (A-Z directory)

## Technical Details

- **Frontend**: Static HTML/CSS/JS — no framework, no bundler
- **Backend**: AI chord detection via HuggingFace Spaces (FastAPI + librosa)
- **Hosting**: GitHub Pages
- **Audio processing**: 16kHz sample rate, hop length 2048, chroma CQT analysis
- **Chord diagrams**: 221 chords rendered as SVG (guitar + keyboard)
- **PWA**: Service worker with offline support
- **Languages**: English and Malayalam
- **Build system**: Custom Node.js static site generator (zero npm dependencies)

## Frequently Asked Questions

**Is Swaram really free?**
Yes. Swaram is completely free with no subscriptions, no premium tiers, and no usage limits. No account or signup is required. Upload any song and get chords instantly.

**Is Swaram a free alternative to Chordify?**
Yes. Swaram offers AI chord detection from audio files and YouTube links, similar to Chordify, but without the $6.99/month paywall. Swaram also includes features Chordify doesn't offer, like Beginner Mode with automatic chord simplification and capo suggestions.

**What audio formats does Swaram support?**
MP3, WAV, M4A, OGG, FLAC, AAC, WMA, and WebM.

**Can Swaram detect chords from YouTube videos?**
Yes. Paste any YouTube link and Swaram extracts the audio and detects chords automatically — no need to download the video first.

**Does Swaram work for non-English songs?**
Yes. The AI analyzes the audio signal, not lyrics. It works for songs in any language — Hindi, Spanish, Korean, Arabic, Malayalam, or any other language.

**How accurate is the AI chord detection?**
The AI uses chromagram analysis to detect chords and is most accurate for songs with clear harmonic content. Complex jazz voicings or heavily distorted audio may have lower accuracy. Beginner Mode helps by simplifying complex detections into standard chords.

**Do I need to download an app?**
No. Swaram works entirely in the browser on any device — desktop, tablet, or mobile. It's also a Progressive Web App (PWA) that can be installed for offline access.

## Links

- Homepage: ${BASE_URL}/
- AI Chord Finder: ${BASE_URL}/chord-finder.html
- Vocal Remover and Karaoke Maker: ${BASE_URL}/vocal-remover.html
- Chord Identifier: ${BASE_URL}/chord-identifier.html
- Chord Progression Builder: ${BASE_URL}/chord-progressions.html
- Song Library: ${BASE_URL}/songs.html
- Browse All Chords: ${BASE_URL}/chords/browse.html
- Privacy Policy: ${BASE_URL}/privacy-policy.html
- YouTube: https://www.youtube.com/@almightyone8205
`;

    fs.writeFileSync(path.join(ROOT, 'llms.txt'), llmsShort);
    fs.writeFileSync(path.join(ROOT, 'llms-full.txt'), llmsFull);
}

function pingWebSub() {
    const body = 'hub.mode=publish&hub.url=' + encodeURIComponent(BASE_URL + '/feed.xml');
    return new Promise((resolve) => {
        const req = https.request({
            hostname: 'pubsubhubbub.appspot.com',
            path: '/',
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(body),
            },
        }, (res) => {
            if (res.statusCode === 204 || res.statusCode === 200) {
                console.log('WebSub ping sent — Google notified of feed update.');
            } else {
                console.log('WebSub ping returned HTTP ' + res.statusCode + ' (non-fatal, Google will still crawl naturally).');
            }
            res.resume();
            resolve();
        });
        req.on('error', (err) => {
            console.log('WebSub ping failed: ' + err.message + ' (non-fatal).');
            resolve();
        });
        req.write(body);
        req.end();
    });
}

function pingSitemap() {
    const sitemapUrl = encodeURIComponent(BASE_URL + '/sitemap.xml');
    return new Promise((resolve) => {
        https.get(`https://www.bing.com/ping?sitemap=${sitemapUrl}`, (res) => {
            if (res.statusCode === 200) {
                console.log('Sitemap ping sent to Bing (HTTP 200).');
            } else {
                console.log(`Sitemap ping to Bing returned HTTP ${res.statusCode} (use IndexNow instead).`);
            }
            res.resume();
            resolve();
        }).on('error', (err) => {
            console.log(`Sitemap ping to Bing failed: ${err.message} (non-fatal).`);
            resolve();
        });
    });
}


// ===== Service Worker Precache Updater =====
// NOTE: Song/lyrics/category/artist pages are intentionally NOT precached
// in sw.js to ensure every page visit requires a network request (for ad impressions).
// Only app shell assets (CSS, JS, homepage) are cached by the service worker.

// ===== Songs Page Pre-renderer =====

function generateSongsPage(songs, allCategories, allArtists, aiChordPages, libraryPages, outputRoot = ROOT) {
    const songsHtmlPath = path.join(outputRoot, 'songs.html');
    let html = fs.readFileSync(songsHtmlPath, 'utf-8');

    // Pre-render song cards (replace content between songs-grid tags)
    const songCards = songs.map(renderSongCard).join('\n');
    html = html.replace(
        /(<div id="songs-grid" class="songs-grid">)[\s\S]*?(<\/div>\s*<div id="no-results")/,
        `$1${songCards}$2`
    );

    // Pre-render song count
    html = html.replace(
        /(<span id="song-count">)[\s\S]*?(<\/span>)/,
        `$1${songs.length}$2`
    );

    // Pre-render category tags
    const categoryTags = allCategories
        .map(c => `<a href="/category/${slugify(c)}/" class="browse-tag">${escapeHtml(c)}</a>`)
        .join('\n');
    html = html.replace(
        /(<div id="category-tags" class="tag-list">)[\s\S]*?(<\/div>)/,
        `$1${categoryTags}$2`
    );

    // Pre-render artist tags
    const artistTags = allArtists
        .map(a => `<a href="/artist/${slugify(a)}/" class="browse-tag">${escapeHtml(a)}</a>`)
        .join('\n');
    html = html.replace(
        /(<div id="artist-tags" class="tag-list">)[\s\S]*?(<\/div>)/,
        `$1${artistTags}$2`
    );

    // Pre-render recently added chord cards (for Googlebot discovery)
    if (aiChordPages && aiChordPages.length > 0) {
        const sorted = [...aiChordPages]
            .filter(e => e.slug && e.title)
            .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
        const recent = sorted.slice(0, 10);
        const recentCards = recent.map(entry => {
            const title = (entry.title || entry.slug).replace(/</g, '&lt;');
            const artist = (entry.artist || '').replace(/</g, '&lt;');
            return `<a class="recently-added-card" href="/chords/${entry.slug}/">`
                + `<div class="ra-title">${title}</div>`
                + (artist ? `<div class="ra-artist">${artist}</div>` : '')
                + `</a>`;
        }).join('\n');
        html = html.replace(
            /(<div id="recently-added-row" class="recently-added-row">)[\s\S]*?(<\/div>\s*<\/div>\s*<nav id="az-letter-bar")/,
            `$1\n${recentCards}\n</div>\n</div>\n<nav id="az-letter-bar"`
        );
    }

    const letterLinks = (libraryPages || [])
        .map(page => new URL(page.loc).pathname)
        .filter(urlPath => /^\/library\/[a-z]+\/$/.test(urlPath))
        .sort()
        .map(urlPath => {
            const slug = urlPath.split('/')[2];
            const letter = slug === 'other' ? '#' : slug.toUpperCase();
            return `<a class="az-letter-btn" href="${urlPath}">${letter}</a>`;
        }).join('\n');
    html = html.replace(
        /(<nav id="az-letter-bar"[^>]*>)[\s\S]*?(<\/nav>)/,
        (_, open, close) => `${open}\n${letterLinks || '<a href="/library/">Song directory</a>'}\n${close}`
    );

    fs.writeFileSync(songsHtmlPath, html);
}

// ===== Homepage Featured Songs Pre-renderer =====

function generateHomepageFeaturedSongs(songs) {
    const indexHtmlPath = path.join(ROOT, 'index.html');
    let html = fs.readFileSync(indexHtmlPath, 'utf-8');

    const featured = songs.slice(0, 3);
    const songCards = featured.map(renderSongCard).join('\n');

    html = html.replace(
        /(<div class="songs-grid" id="featured-songs">)[\s\S]*?(<\/div>\s*<div class="songs-cta">)/,
        `$1\n${songCards}\n$2`
    );

    fs.writeFileSync(indexHtmlPath, html);
}

// ===== Homepage Recently Added Chords Pre-renderer =====

function generateHomepageRecentChords(aiChordPages) {
    const indexHtmlPath = path.join(ROOT, 'index.html');
    let html = fs.readFileSync(indexHtmlPath, 'utf-8');

    const sorted = [...aiChordPages]
        .filter(e => e.slug && e.title)
        .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    const recent = sorted.slice(0, 8);

    const IN_FEED_AD = `                    <div class="recently-added-card" data-swaram-ad-format="fluid" data-swaram-ad-layout-key="-dw-26-o-69+rj" data-swaram-ad-slot="6173198662"></div>`;

    const cards = recent.map((entry, i) => {
        const title = (entry.title || entry.slug).replace(/</g, '&lt;');
        const artist = (entry.artist || '').replace(/</g, '&lt;');
        const card = `                    <a class="recently-added-card" href="/chords/${entry.slug}/">`
            + `<div class="ra-title">${title}</div>`
            + (artist ? `<div class="ra-artist">${artist}</div>` : '')
            + `</a>`;
        // Inject in-feed ad as 5th card (after index 3)
        return i === 3 ? card + '\n' + IN_FEED_AD : card;
    }).join('\n');

    html = html.replace(
        /(<!-- BUILD:RECENT_CHORDS -->)[\s\S]*?(<!-- \/BUILD:RECENT_CHORDS -->)/,
        `$1\n${cards}\n$2`
    );

    fs.writeFileSync(indexHtmlPath, html);
}

function generateChordLibrary(entries, templates, outputRoot = ROOT) {
    const pageSize = 200;
    const groups = new Map();
    const slugs = new Set();
    for (const entry of entries) {
        const slug = entry.slug || entry.s;
        if (typeof slug !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(slug)) {
            throw new Error('Chord library entry has an invalid slug');
        }
        if (slugs.has(slug)) continue;
        slugs.add(slug);
        const title = cleanMetadataText(entry.title ?? entry.t, 'Unknown Song');
        const artist = cleanMetadataText(entry.artist ?? entry.a, '');
        const initial = title.charAt(0).toUpperCase();
        const letter = /^[A-Z]$/.test(initial) ? initial : '#';
        if (!groups.has(letter)) groups.set(letter, []);
        groups.get(letter).push({ slug, title, artist });
    }
    const letters = [...groups.keys()].sort();
    const letterPath = letter => `/library/${letter === '#' ? 'other' : letter.toLowerCase()}/`;
    const pagePath = (letter, page) => `${letterPath(letter)}${page === 1 ? '' : `page/${page}/`}`;
    const letterLabel = letter => letter === '#' ? 'Numbers and other titles' : letter;
    const letterLinks = letters.map(letter =>
        `<a href="${letterPath(letter)}" class="category-tag">${letterLabel(letter)}</a>`
    ).join('\n');
    const pages = [];

    function writePage(urlPath, heading, description, content, items) {
        const canonicalUrl = BASE_URL + urlPath;
        const title = `${heading} | Swaram`;
        let html = fillHead(templates.libraryPage, templates.partials, {
            TITLE: escapeHtml(title),
            DESCRIPTION: escapeHtml(description),
            KEYWORDS: 'song chord library, guitar chords, keyboard chords',
            CANONICAL_URL: canonicalUrl,
            OG_TITLE: escapeHtml(title),
            OG_DESCRIPTION: escapeHtml(description),
            OG_URL: canonicalUrl,
            TWITTER_TITLE: escapeHtml(title),
            TWITTER_DESCRIPTION: escapeHtml(description),
            EXTRA_HEAD: '',
        });
        html = fillPartials(html, templates.partials);
        const structuredData = {
            '@context': 'https://schema.org',
            '@type': 'CollectionPage',
            name: heading,
            description,
            url: canonicalUrl,
            mainEntity: {
                '@type': 'ItemList',
                numberOfItems: items.length,
                itemListElement: items.map((item, index) => ({
                    '@type': 'ListItem',
                    position: index + 1,
                    name: item.title,
                    url: BASE_URL + item.url,
                })),
            },
        };
        const replacements = {
            LIBRARY_HEADING: escapeHtml(heading),
            LIBRARY_DESCRIPTION: escapeHtml(description),
            LETTER_LINKS: letterLinks,
            LIBRARY_CONTENT: content,
            STRUCTURED_DATA: JSON.stringify(structuredData).replace(/</g, '\\u003c'),
        };
        for (const [token, value] of Object.entries(replacements)) {
            html = html.replace(`{{${token}}}`, () => value);
        }
        const outDir = path.join(outputRoot, ...urlPath.split('/').filter(Boolean));
        mkdirp(outDir);
        const file = path.join(outDir, 'index.html');
        // Preserve timestamps when the directory content has not changed.
        if (!fs.existsSync(file) || fs.readFileSync(file, 'utf-8') !== html) {
            fs.writeFileSync(file, html);
        }
        pages.push({ loc: canonicalUrl, lastmod: fs.statSync(file).mtime.toISOString().split('T')[0] });
    }

    let hubContent = '';
    for (const letter of letters) {
        const songs = groups.get(letter);
        songs.sort((a, b) => a.title.localeCompare(b.title, 'en') || a.slug.localeCompare(b.slug, 'en'));
        const count = Math.ceil(songs.length / pageSize);
        const pagination = currentPage => {
            const links = [];
            for (let page = 1; page <= count; page++) {
                links.push(page === currentPage
                    ? `<span class="category-tag" aria-current="page">Page ${page}</span>`
                    : `<a class="category-tag" href="${pagePath(letter, page)}">Page ${page}</a>`);
            }
            return `<nav class="category-link-list" aria-label="${letterLabel(letter)} pages">${links.join('\n')}</nav>`;
        };
        hubContent += `<section><h2>${letterLabel(letter)} <small>(${songs.length} songs)</small></h2>${pagination(0)}</section>\n`;
        for (let page = 1; page <= count; page++) {
            const slice = songs.slice((page - 1) * pageSize, page * pageSize);
            const cards = slice.map(song =>
                `<a class="chord-browse-card" href="/chords/${song.slug}/"><div class="cb-info">`
                + `<div class="cb-title">${escapeHtml(song.title)}</div>`
                + (song.artist ? `<div class="cb-artist">${escapeHtml(song.artist)}</div>` : '')
                + '</div></a>'
            ).join('\n');
            const heading = `${letterLabel(letter)} Song Chords - Page ${page}`;
            const description = `Browse ${letterLabel(letter)} song titles, page ${page} of ${count}. Showing ${(page - 1) * pageSize + 1}-${Math.min(page * pageSize, songs.length)} of ${songs.length} guitar and keyboard chord charts.`;
            const content = '<p><a href="/library/">All song titles</a></p>'
                + pagination(page) + `<div class="chord-browse-grid">${cards}</div>` + pagination(page);
            writePage(pagePath(letter, page), heading, description, content,
                slice.map(song => ({ title: song.title, url: `/chords/${song.slug}/` })));
        }
    }
    writePage('/library/', 'Song Chord Directory',
        `Browse ${slugs.size} AI-detected song chord charts by title. Open guitar and keyboard chord pages without loading the full search catalog.`,
        hubContent || '<p>No chord charts are available yet. <a href="/chord-finder.html">Try the chord finder</a>.</p>',
        letters.map(letter => ({ title: letterLabel(letter), url: letterPath(letter) })));
    return pages;
}

function generateChordsBrowsePage(aiChordPages) { // eslint-disable-line no-unused-vars
    return; // browse.html is now a static redirect; no longer pre-rendered
    const browsePath = path.join(ROOT, 'chords', 'browse.html');
    if (!fs.existsSync(browsePath)) return;
    let html = fs.readFileSync(browsePath, 'utf-8');

    const entries = aiChordPages
        .filter(e => e.slug && e.title)
        .sort((a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }));

    // Group by first letter
    const groups = {};
    for (const entry of entries) {
        const firstChar = (entry.title || entry.slug).charAt(0).toUpperCase();
        const letter = /[A-Z]/.test(firstChar) ? firstChar : '#';
        if (!groups[letter]) groups[letter] = [];
        groups[letter].push(entry);
    }

    const letters = Object.keys(groups).sort((a, b) => {
        if (a === '#') return -1;
        if (b === '#') return 1;
        return a.localeCompare(b);
    });

    // A-Z navigation
    const azNav = letters.map(l => `            <a href="#letter-${l === '#' ? 'num' : l}">${l}</a>`).join('\n');
    html = html.replace(
        /(<!-- BUILD:AZ_NAV -->)[\s\S]*?(<!-- \/BUILD:AZ_NAV -->)/,
        `$1\n${azNav}\n$2`
    );

    // Directory listing
    let directory = '';
    for (const letter of letters) {
        const id = letter === '#' ? 'num' : letter;
        directory += `        <section class="az-section" id="letter-${id}">\n`;
        directory += `            <h3 class="az-letter">${letter}</h3>\n`;
        directory += `            <ul class="az-list">\n`;
        for (const entry of groups[letter]) {
            const title = (entry.title || entry.slug).replace(/</g, '&lt;').replace(/"/g, '&quot;');
            const artist = (entry.artist || '').replace(/</g, '&lt;');
            const artistSuffix = artist ? ` <span class="az-artist">— ${artist}</span>` : '';
            directory += `                <li><a href="/chords/${entry.slug}/">${title}</a>${artistSuffix}</li>\n`;
        }
        directory += `            </ul>\n`;
        directory += `        </section>\n`;
    }

    html = html.replace(
        /(<!-- BUILD:CHORD_DIRECTORY -->)[\s\S]*?(<!-- \/BUILD:CHORD_DIRECTORY -->)/,
        `$1\n${directory}$2`
    );

    // Update count
    html = html.replace(
        /(<!-- BUILD:CHORD_COUNT -->)[\s\S]*?(<!-- \/BUILD:CHORD_COUNT -->)/,
        `$1${entries.length}$2`
    );

    fs.writeFileSync(browsePath, html);
}

// ===== AI-Generated Chord Pages (Supabase → Static HTML) =====

const SUPABASE_URL = 'https://jfnccekkhffonkjkmxyf.supabase.co';
const SUPABASE_KEY = 'sb_publishable_KJA4VzMAjt2WVEEg0JKMfg_lDrABAZK';

/**
 * Fetch all generated chord entries that have metadata (slug != null) from Supabase.
 * Page by unique video ID to avoid deep offsets over large chord payloads.
 */
async function fetchGeneratedChords({ fetchImpl = fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    const columns = 'video_id,title,artist,slug,chords,created_at,youtube_title';
    const url = new URL(`${SUPABASE_URL}/rest/v1/generated_chords`);
    url.searchParams.set('select', columns);
    url.searchParams.set('slug', 'not.is.null');
    url.searchParams.set('youtube_title', 'not.is.null');
    url.searchParams.set('created_at', 'not.is.null');
    url.searchParams.set('order', 'video_id.desc');
    const headers = {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
    };
    const allData = [];
    try {
        let pageSize = 50;
        const seenVideoIds = new Set();
        while (true) {
            let resp;
            let lastError;
            for (let attempt = 0; attempt < 5; attempt++) {
                try {
                    resp = await fetchImpl(url.toString(), {
                        headers: { ...headers, 'Range': `0-${pageSize - 1}` }
                    });
                    if (resp.status >= 500 || resp.status === 429) {
                        if (resp.status >= 500 && pageSize > 1 &&
                            /"code"\s*:\s*"57014"/.test(await resp.clone().text())) {
                            pageSize = Math.max(1, Math.floor(pageSize / 2));
                            console.warn(`[Supabase] Statement timed out after ${allData.length} entries; reducing page size to ${pageSize}.`);
                            attempt = -1;
                            continue;
                        }
                        lastError = new Error(`Supabase returned HTTP ${resp.status}`);
                        if (attempt < 4) {
                            await sleep(1000 * 2 ** attempt);
                            continue;
                        }
                    }
                    break;
                } catch (err) {
                    resp = null;
                    lastError = err;
                    if (attempt < 4) {
                        await sleep(1000 * 2 ** attempt);
                    }
                }
            }
            if (!resp) throw lastError || new Error('Supabase request failed');
            if (resp.status === 400) {
                const details = await resp.text();
                console.warn(`[Supabase] Request rejected with HTTP 400: ${details.slice(0, 500)}`);
                return null;
            }
            if (!resp.ok && resp.status !== 206) {
                const details = await resp.text();
                throw new Error(`Supabase returned HTTP ${resp.status} while fetching generated chords: ${details.slice(0, 500)}`);
            }
            const data = await resp.json();
            if (!Array.isArray(data) || data.length > pageSize) throw new Error('Supabase returned an invalid chord page');
            for (const entry of data) {
                if (typeof entry.video_id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(entry.video_id) ||
                    typeof entry.created_at !== 'string' || !Number.isFinite(Date.parse(entry.created_at))) {
                    throw new Error('Supabase returned a chord entry with an invalid video ID or creation date');
                }
                if (seenVideoIds.has(entry.video_id)) throw new Error(`Supabase returned a duplicate video ID: ${entry.video_id}`);
                seenVideoIds.add(entry.video_id);
            }
            allData.push(...data);
            if (data.length < pageSize) break;
            url.searchParams.set('video_id', `lt.${data[data.length - 1].video_id}`);
        }
        allData.sort((a, b) => {
            const timeDifference = Date.parse(b.created_at) - Date.parse(a.created_at);
            if (timeDifference) return timeDifference;
            const fractionalMicros = value => (value.match(/\.(\d+)/)?.[1] || '').padEnd(6, '0').slice(3, 6);
            const microDifference = Number(fractionalMicros(b.created_at)) - Number(fractionalMicros(a.created_at));
            if (microDifference) return microDifference;
            return a.video_id === b.video_id ? 0 : a.video_id < b.video_id ? 1 : -1;
        });
        console.log(`[Supabase] Fetched ${allData.length} generated chord entries with metadata.`);
        return allData;
    } catch (err) {
        console.warn(`[Supabase] Error fetching generated chords after ${allData.length} entries: ${err.message}`);
        return null;
    }
}

/**
 * Convert the last generated index into the metadata shape used by derived
 * pages when Supabase is temporarily unavailable. Existing HTML pages remain
 * untouched; this only keeps their links in generated site artifacts.
 */
function loadExistingChordIndex() {
    const indexPath = path.join(ROOT, 'chords', 'index.json');
    try {
        const entries = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
        if (!Array.isArray(entries)) return [];
        return entries.map(entry => ({
            title: entry.t || '',
            artist: entry.a || '',
            slug: entry.s || '',
            created_at: entry.dt || '',
            chords: { chords: [] },
        })).filter(entry => entry.slug);
    } catch (err) {
        console.warn(`[AI Chords] Could not load existing chord index: ${err.message}`);
        return [];
    }
}

/**
 * Deduplicate entries by slug — same song from different YouTube uploads
 * gets one canonical page. Picks the entry with most chord events (better analysis).
 */
function deduplicateBySlug(entries) {
    const SLUG_RE = /^[a-zA-Z0-9_-]+$/;
    const bySlug = {};
    for (const entry of entries) {
        if (!entry.slug || !SLUG_RE.test(entry.slug)) continue; // skip invalid slugs
        const chordCount = entry.chords?.chords?.length || 0;
        const existing = bySlug[entry.slug];
        if (!existing) {
            bySlug[entry.slug] = entry;
        } else {
            const existingCount = existing.chords?.chords?.length || 0;
            // Always preserve the newest created_at across all duplicates for "recently added"
            const newestAt = (entry.created_at || '') > (existing.created_at || '') ? entry.created_at : existing.created_at;
            if (chordCount > existingCount) {
                bySlug[entry.slug] = { ...entry, created_at: newestAt };
            } else {
                bySlug[entry.slug] = { ...existing, created_at: newestAt };
            }
        }
    }
    return Object.values(bySlug);
}

// ---------------------------------------------------------------------------
// Beginner mode utilities (keep in sync with js/chord-utils.js)
// ---------------------------------------------------------------------------
const B_NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const B_FLAT_MAP = { 'Db': 'C#', 'Eb': 'D#', 'Fb': 'E', 'Gb': 'F#', 'Ab': 'G#', 'Bb': 'A#', 'Cb': 'B' };
const B_BEGINNER_CHORDS = new Set(['C','D','E','F','G','A','Am','Dm','Em','A7','B7','D7','E7','G7']);
const B_BEGINNER_7THS = new Set(['A7','B7','D7','E7','G7']);

function bTranspose(chord, semitones) {
    if (!chord || semitones === 0) return chord;
    if (chord.includes('/')) {
        const p = chord.split('/');
        return bTranspose(p[0], semitones) + '/' + bTranspose(p[1], semitones);
    }
    const m = chord.match(/^([A-G][#b]?)(.*)/);
    if (!m) return chord;
    let root = m[1];
    if (B_FLAT_MAP[root]) root = B_FLAT_MAP[root];
    const idx = B_NOTES.indexOf(root);
    if (idx < 0) return chord;
    return B_NOTES[((idx + semitones) % 12 + 12) % 12] + m[2];
}

function bSimplify(chord) {
    if (!chord) return chord;
    if (chord.includes('/')) chord = chord.split('/')[0];
    const m = chord.match(/^([A-G][#b]?)(.*)/);
    if (!m) return chord;
    let root = m[1], q = m[2];
    if (B_FLAT_MAP[root]) root = B_FLAT_MAP[root];
    if (q === '5') return root;
    if (/^m?1[13]/.test(q)) return root + (q.startsWith('m') ? 'm' : '');
    if (/m?.*9/.test(q)) return root + (q.startsWith('m') && !q.startsWith('maj') ? 'm' : '');
    if (q === '7sus4') return root;
    if (q === 'm7b5') return root + 'm';
    if (q === 'dim') return root + 'm';
    if (q === 'aug') return root;
    if (q === '6') return root;
    if (q === 'm6') return root + 'm';
    if (q === 'sus4' || q === 'sus2') return root;
    if (q === 'add2') return root;
    if (q === 'M7' || q === 'maj7') return root;
    if (q === 'm7') return root + 'm';
    if (q.startsWith('7')) return B_BEGINNER_7THS.has(root + '7') ? root + '7' : root;
    return root + q;
}

function bFindOptimalCapo(chordEvents) {
    if (!chordEvents || !chordEvents.length) return 0;
    const seen = new Set();
    for (const e of chordEvents) seen.add(bSimplify(e.chord));
    const unique = [...seen];
    let bestCapo = 0, bestScore = -1;
    for (let capo = 0; capo <= 7; capo++) {
        let score = 0;
        for (const c of unique) {
            if (B_BEGINNER_CHORDS.has(bTranspose(c, -capo))) score++;
        }
        if (score > bestScore) { bestScore = score; bestCapo = capo; }
    }
    return bestCapo;
}

function bComputeDifficulty(chordEvents, capo) {
    if (!chordEvents || !chordEvents.length) return 'easy';
    const seen = new Set();
    for (const e of chordEvents) {
        seen.add(bTranspose(bSimplify(e.chord), -capo));
    }
    const unique = [...seen];
    let bc = 0;
    for (const c of unique) { if (B_BEGINNER_CHORDS.has(c)) bc++; }
    const ratio = bc / unique.length;
    if (ratio >= 1) return 'easy';
    if (ratio >= 0.7) return 'moderate';
    return 'advanced';
}

function extractUniqueChords(chordsData) {
    const events = chordsData?.chords || [];
    const seen = new Set();
    const unique = [];
    for (const evt of events) {
        if (!seen.has(evt.chord)) {
            seen.add(evt.chord);
            unique.push(evt.chord);
        }
    }
    return unique;
}

/**
 * Extract YouTube video ID from a standard YouTube URL.
 */
function extractVideoIdFromEntry(entry) {
    return entry.video_id || '';
}

function compareRelatedEntries(a, b) {
    const slugCmp = (a.slug || '').localeCompare(b.slug || '');
    if (slugCmp !== 0) return slugCmp;

    const titleCmp = (a.title || '').localeCompare(b.title || '');
    if (titleCmp !== 0) return titleCmp;

    return (a.artist || '').localeCompare(b.artist || '');
}

function selectStableRelatedEntries(entries, currentSlug, limit, excludedArtist = '') {
    if (!entries || entries.length === 0 || limit <= 0) return [];

    let low = 0;
    let high = entries.length;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if ((entries[middle].slug || '').localeCompare(currentSlug) > 0) high = middle;
        else low = middle + 1;
    }

    const related = [];
    for (let offset = 0; offset < entries.length && related.length < limit; offset++) {
        const entry = entries[(low + offset) % entries.length];
        if (entry.slug !== currentSlug && entry.artist !== excludedArtist) related.push(entry);
    }
    return related;
}

function buildRelatedIndex(entries, difficultyMap) {
    const byArtist = new Map();
    const byDifficulty = new Map();

    for (const entry of entries) {
        if (entry.artist) {
            if (!byArtist.has(entry.artist)) byArtist.set(entry.artist, []);
            byArtist.get(entry.artist).push(entry);
        }

        const difficulty = difficultyMap.get(entry.slug);
        if (!byDifficulty.has(difficulty)) byDifficulty.set(difficulty, []);
        byDifficulty.get(difficulty).push(entry);
    }

    for (const group of [...byArtist.values(), ...byDifficulty.values()]) {
        group.sort(compareRelatedEntries);
    }

    return { byArtist, byDifficulty };
}

/**
 * Generate a static AI chord page at /chords/{slug}/index.html
 */
function generateChordsPage(entry, templates, relatedIndex, difficultyMap) {
    const { partials, chordsPage } = templates;
    const title = entry.title || 'Unknown Song';
    const artist = entry.artist || 'Unknown Artist';
    const metadataTitle = cleanMetadataText(title, 'Unknown Song');
    const metadataArtist = cleanMetadataText(artist, 'Unknown Artist');
    const slug = entry.slug;
    const videoId = extractVideoIdFromEntry(entry);
    const canonicalUrl = `${BASE_URL}/chords/${slug}/`;
    const chordCount = entry.chords?.chords?.length || 0;

    // Pre-compute beginner mode data for SEO
    const chordEvents = entry.chords?.chords || [];
    const beginnerCapo = bFindOptimalCapo(chordEvents);
    const beginnerDifficulty = bComputeDifficulty(chordEvents, beginnerCapo);

    const pageTitle = formatChordPageTitle(metadataTitle, metadataArtist);
    const pageDesc = formatChordPageDescription(metadataTitle, metadataArtist);
    const chordPageSummary = formatChordPageSummary(metadataTitle, metadataArtist, chordCount, Boolean(videoId));
    const keywords = `${metadataTitle} chords, ${metadataArtist} chords, guitar chords, keyboard chords, chord progression, AI chord detection`;

    // Structured data
    const sdObj = {
        "@context": "https://schema.org",
        "@type": "MusicComposition",
        "name": metadataTitle,
        "composer": { "@type": "Person", "name": metadataArtist },
        "url": canonicalUrl,
        "description": pageDesc,
        "educationalLevel": { easy: 'Beginner', moderate: 'Intermediate', advanced: 'Advanced' }[beginnerDifficulty] || 'Beginner',
    };

    const breadcrumbObj = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
            { "@type": "ListItem", "position": 1, "name": "Home", "item": `${BASE_URL}/` },
            { "@type": "ListItem", "position": 2, "name": "Song Library", "item": `${BASE_URL}/songs.html` },
            { "@type": "ListItem", "position": 3, "name": `${metadataTitle} Chords`, "item": canonicalUrl }
        ]
    };

    // VideoObject for YouTube embeds
    let videoSd = '';
    if (videoId) {
        const videoObj = {
            "@context": "https://schema.org",
            "@type": "VideoObject",
            "name": `${metadataTitle} - AI-Detected Chords`,
            "description": `Watch and play along with AI-detected chords for ${metadataTitle} by ${metadataArtist}. ${chordCount} chords detected.`,
            "thumbnailUrl": `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
            "embedUrl": `https://www.youtube.com/embed/${videoId}`,
            "uploadDate": entry.created_at ? entry.created_at.replace(/ /, 'T').replace(/\+00$/, '+00:00') : "2026-01-01T00:00:00+05:30",
            "publisher": { "@type": "Organization", "name": "Swaram", "url": `${BASE_URL}/` }
        };
        videoSd = '\n    </script>\n\n    <script type="application/ld+json">\n    ' + JSON.stringify(videoObj, null, 2);
    }

    const structuredData = JSON.stringify(sdObj, null, 2) +
        '\n    </script>\n\n    <script type="application/ld+json">\n    ' +
        JSON.stringify(breadcrumbObj, null, 2) + videoSd;

    // Meta bar — only chord count, no key/time since backend doesn't provide them
    const metaBar = `<span class="meta-pill"><span class="meta-label">Chords</span> ${chordCount} detected</span>`;

    // YouTube embed — controllable player container (not static iframe)
    const youtubeEmbed = videoId
        ? `<div id="youtube-player-container" class="youtube-player-container">
                    <div id="youtube-player"></div>
                </div>`
        : '';

    // Unique chords
    const uniqueChords = extractUniqueChords(entry.chords);
    const chordsUsedHtml = uniqueChords
        .map(c => `<span class="chord-badge" data-original="${escapeHtml(c)}">${escapeHtml(c)}</span>`)
        .join('\n                        ');

    // Chord data as JSON for client-side player
    const chordDataJson = JSON.stringify(entry.chords?.chords || []);

    // Assemble
    let page = chordsPage;
    page = fillHead(page, partials, {
        TITLE: escapeHtml(pageTitle),
        DESCRIPTION: escapeHtml(pageDesc),
        KEYWORDS: escapeHtml(keywords),
        CANONICAL_URL: canonicalUrl,
        OG_TITLE: escapeHtml(pageTitle),
        OG_DESCRIPTION: escapeHtml(pageDesc),
        OG_URL: canonicalUrl,
        TWITTER_TITLE: escapeHtml(pageTitle),
        TWITTER_DESCRIPTION: escapeHtml(pageDesc),
        EXTRA_HEAD: '',
    });
    page = fillPartials(page, partials);
    page = page
        .replace(/\{\{SONG_TITLE\}\}/g, escapeHtml(title))
        .replace(/\{\{ARTIST\}\}/g, escapeHtml(artist))
        .replace('{{PAGE_SUMMARY}}', escapeHtml(chordPageSummary))
        .replace(/\{\{KEY\}\}/g, '')
        .replace('{{META_BAR}}', metaBar)
        .replace('{{CHORDS_USED}}', chordsUsedHtml)
        .replace('{{YOUTUBE_EMBED}}', youtubeEmbed)
        .replace(/\{\{VIDEO_ID\}\}/g, escapeHtml(videoId))
        .replace('{{CHORD_DATA_JSON}}', chordDataJson)
        .replace('{{BEGINNER_CAPO}}', String(beginnerCapo))
        .replace('{{BEGINNER_DIFFICULTY}}', beginnerDifficulty)
        .replace('{{STRUCTURED_DATA}}', structuredData);

    // Related chords — same artist first, then same difficulty, for internal link discovery
    let relatedHtml = '';
    if (relatedIndex && difficultyMap) {
        const sameArtist = relatedIndex.byArtist.get(entry.artist) || [];
        const sameDifficulty = relatedIndex.byDifficulty.get(beginnerDifficulty) || [];
        const stableArtistMatches = selectStableRelatedEntries(sameArtist, slug, 3);
        const stableDifficultyMatches = selectStableRelatedEntries(
            sameDifficulty,
            slug,
            5 - Math.min(stableArtistMatches.length, 3),
            entry.artist
        );
        const related = [...stableArtistMatches, ...stableDifficultyMatches].slice(0, 5);
        if (related.length > 0) {
            const links = related.map(r => {
                const rTitle = escapeHtml(r.title || r.slug);
                const rArtist = escapeHtml(r.artist || '');
                return `<a href="/chords/${r.slug}/" class="related-chord-link">${rTitle}${rArtist ? ` — ${rArtist}` : ''}</a>`;
            }).join('\n                    ');
            relatedHtml = `
        <section class="related-chords-section">
            <h3>Related Chords</h3>
            <div class="related-chords-grid">
                    ${links}
            </div>
        </section>`;
        }
    }
    page = page.replace('{{RELATED_CHORDS}}', relatedHtml);

    const outDir = path.join(ROOT, 'chords', slug);
    mkdirp(outDir);
    fs.writeFileSync(path.join(outDir, 'index.html'), page);
}

function generateChordRedirect(oldSlug, newSlug) {
    const targetUrl = `/chords/${newSlug}/`;
    const canonicalUrl = `${BASE_URL}/chords/${newSlug}/`;
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="robots" content="noindex, follow">
<meta http-equiv="refresh" content="0;url=${targetUrl}">
<link rel="canonical" href="${canonicalUrl}">
<title>Redirecting...</title>
</head>
<body>
<p>This page has moved. <a href="${targetUrl}">Click here</a> if not redirected.</p>
<script>window.location.replace('${targetUrl}');</script>
</body>
</html>`;
    const outDir = path.join(ROOT, 'chords', oldSlug);
    mkdirp(outDir);
    fs.writeFileSync(path.join(outDir, 'index.html'), html);
}

// ===== Main =====

async function main() {
    console.log('Swaram Build - Starting...\n');

    // Load templates
    const templates = loadTemplates();
    console.log('Templates loaded.');

    // Load songs index
    const indexPath = path.join(ROOT, 'songs', 'index.json');
    const songsIndex = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
    console.log(`Found ${songsIndex.length} songs in index.json`);

    // Parse each song's .md file
    const songs = songsIndex.map(songMeta => {
        const mdPath = path.join(ROOT, 'songs', songMeta.file);
        const raw = fs.readFileSync(mdPath, 'utf-8');
        const { metadata, body } = parseFrontmatter(raw);
        return {
            ...metadata,
            ...songMeta,
            fullTitle: metadata.title || songMeta.title,
            body,
        };
    });

    // Collect categories and artists
    const categoriesMap = {};
    const artistsMap = {};
    for (const song of songs) {
        const cat = song.category || 'General';
        if (!categoriesMap[cat]) categoriesMap[cat] = [];
        categoriesMap[cat].push(song);

        const artist = song.artist || 'Unknown';
        if (!artistsMap[artist]) artistsMap[artist] = [];
        artistsMap[artist].push(song);
    }

    const allCategories = Object.keys(categoriesMap);
    const allArtists = Object.keys(artistsMap);

    // Generate song pages
    let songPagesCount = 0;
    for (const song of songs) {
        generateSongPage(song, song.body, templates);
        songPagesCount++;
    }
    console.log(`Generated ${songPagesCount} song pages.`);

    // Generate lyrics pages
    let lyricsPagesCount = 0;
    for (const song of songs) {
        generateLyricsPage(song, song.body, templates);
        lyricsPagesCount++;
    }
    console.log(`Generated ${lyricsPagesCount} lyrics pages.`);

    // Generate category pages
    for (const [categoryName, categorySongs] of Object.entries(categoriesMap)) {
        generateCategoryPage(categoryName, categorySongs, allCategories, templates);
    }
    console.log(`Generated ${allCategories.length} category pages: ${allCategories.join(', ')}`);

    // Generate artist pages
    for (const [artistName, artistSongs] of Object.entries(artistsMap)) {
        generateArtistPage(artistName, artistSongs, templates);
    }
    console.log(`Generated ${allArtists.length} artist pages: ${allArtists.join(', ')}`);

    // Generate chord progression key pages
    const progressionKeys = generateProgressionPages(templates);
    console.log(`Generated ${progressionKeys.length} chord progression key pages.`);

    // Generate AI chord pages from Supabase
    let aiChordPages = [];
    try {
        const generatedChords = await fetchGeneratedChords();
        const supabaseAvailable = generatedChords !== null;
        aiChordPages = supabaseAvailable
            ? deduplicateBySlug(generatedChords)
            : loadExistingChordIndex();

        if (!supabaseAvailable) {
            console.warn(`[AI Chords] Supabase unavailable; preserving ${aiChordPages.length} existing chord entries.`);
        }

        if (supabaseAvailable) {
            // Filter out entries with 0 detected chords (soft 404 risk — wastes crawl budget)
            const beforeFilter = aiChordPages.length;
            aiChordPages = aiChordPages.filter(e => (e.chords?.chords?.length || 0) > 0);
            const skipped = beforeFilter - aiChordPages.length;
            if (skipped > 0) console.log(`  Skipped ${skipped} entries with 0 chords detected (soft 404 prevention).`);
        }

        if (supabaseAvailable) {
            // Pre-compute difficulty for all entries (avoids O(n²) in related chords)
            const difficultyMap = new Map();
            for (const entry of aiChordPages) {
                const chords = entry.chords?.chords || [];
                difficultyMap.set(entry.slug, bComputeDifficulty(chords, bFindOptimalCapo(chords)));
            }
            const relatedIndex = buildRelatedIndex(aiChordPages, difficultyMap);

            for (const entry of aiChordPages) {
                generateChordsPage(entry, templates, relatedIndex, difficultyMap);
            }
            console.log(`Generated ${aiChordPages.length} AI chord pages (from ${generatedChords.length} Supabase entries).`);

            // Generate chords/index.json for the browse page
            const chordsIndex = aiChordPages.map(entry => ({
                t: entry.title || 'Unknown Song',
                a: entry.artist || '',
                s: entry.slug,
                d: bComputeDifficulty(entry.chords?.chords || [], bFindOptimalCapo(entry.chords?.chords || [])),
                c: bFindOptimalCapo(entry.chords?.chords || []),
                dt: entry.created_at || ''
            }));
            chordsIndex.sort((a, b) => a.t.localeCompare(b.t));
            fs.writeFileSync(path.join(ROOT, 'chords', 'index.json'), JSON.stringify(chordsIndex));
            console.log(`Generated chords/index.json with ${chordsIndex.length} entries.`);

            // Lightweight index for recently-added widget (~3KB vs 5MB full index)
            const recentJson = [...chordsIndex]
                .sort((a, b) => (b.dt > a.dt ? 1 : b.dt < a.dt ? -1 : 0))
                .slice(0, 50)
                .map(({ t, a, s }) => ({ t, a, s }));
            fs.writeFileSync(path.join(ROOT, 'chords', 'recent.json'), JSON.stringify(recentJson));
            console.log(`Generated chords/recent.json with ${recentJson.length} entries.`);
        }
    } catch (err) {
        console.warn(`[AI Chords] Skipped: ${err.message}`);
    }

    // Generate redirect pages for renamed slugs
    const redirectsPath = path.join(ROOT, 'chords', 'redirects.json');
    const redirectSlugs = new Set();
    if (aiChordPages.length > 0 && fs.existsSync(redirectsPath)) {
        const validSlugs = new Set(aiChordPages.map(e => e.slug));
        const redirectMap = JSON.parse(fs.readFileSync(redirectsPath, 'utf-8'));
        let redirectCount = 0;
        for (const [oldSlug, newSlug] of Object.entries(redirectMap)) {
            redirectSlugs.add(oldSlug);
            if (validSlugs.has(newSlug)) {
                generateChordRedirect(oldSlug, newSlug);
                redirectCount++;
            }
        }
        if (redirectCount > 0) console.log(`Generated ${redirectCount} chord redirect page(s).`);
    }

    // Deletion is opt-in so a changed or incomplete source inventory cannot remove SEO URLs.
    if (process.env.ALLOW_CHORD_PAGE_CLEANUP === 'true' && aiChordPages.length > 0) {
        const validSlugs = new Set(aiChordPages.map(e => e.slug));
        const chordsDir = path.join(ROOT, 'chords');
        if (fs.existsSync(chordsDir)) {
            const dirs = fs.readdirSync(chordsDir, { withFileTypes: true })
                .filter(d => d.isDirectory())
                .map(d => d.name);
            let removed = 0;
            for (const dir of dirs) {
                if (!validSlugs.has(dir) && !redirectSlugs.has(dir)) {
                    fs.rmSync(path.join(chordsDir, dir), { recursive: true });
                    removed++;
                }
            }
            if (removed > 0) console.log(`Cleaned ${removed} orphaned chord page(s).`);
        }
    }

    // Generate sitemap
    const libraryPages = generateChordLibrary(aiChordPages, templates);
    console.log(`Generated ${libraryPages.length} crawlable chord library pages.`);
    generateSitemap(songs, allCategories, allArtists, progressionKeys, aiChordPages, libraryPages);
    const totalUrls = 8 + songs.length * 2 + allCategories.length + allArtists.length + progressionKeys.length + aiChordPages.length + libraryPages.length;
    console.log(`Sitemap generated with ${totalUrls} URLs.`);
    validateSitemaps();

    generateRSSFeed(songs, aiChordPages);
    console.log(`RSS feed generated (feed.xml).`);
    generateLlmsTxt(aiChordPages);
    console.log(`Generated llms.txt and llms-full.txt (${aiChordPages.length} chord pages referenced).`);
    await pingWebSub();
    await pingSitemap();

    // Pre-render songs.html
    generateSongsPage(songs, allCategories, allArtists, aiChordPages, libraryPages);
    console.log('Pre-rendered songs.html with song cards, browse tags, and count.');

    // Pre-render homepage featured songs + recent chords
    generateHomepageFeaturedSongs(songs);
    generateHomepageRecentChords(aiChordPages);
    console.log(`Pre-rendered index.html with ${Math.min(songs.length, 3)} featured song cards + 8 recent chords.`);
    console.log(`Pre-rendered chords/browse.html with ${aiChordPages.length} chord links (A-Z directory).`);

    // Minify CSS
    const cssSource = fs.readFileSync(path.join(ROOT, 'css', 'styles.css'), 'utf-8');
    const cssMin = minifyCSS(cssSource);
    fs.writeFileSync(path.join(ROOT, 'css', 'styles.min.css'), cssMin);
    const savings = ((1 - cssMin.length / cssSource.length) * 100).toFixed(1);
    console.log(`CSS minified: ${(cssSource.length / 1024).toFixed(1)} KiB → ${(cssMin.length / 1024).toFixed(1)} KiB (${savings}% reduction).`);

    // Summary
    console.log('\n--- Build Summary ---');
    console.log(`Song pages:     ${songPagesCount}`);
    console.log(`Lyrics pages:   ${lyricsPagesCount}`);
    console.log(`Category pages: ${allCategories.length}`);
    console.log(`Artist pages:   ${allArtists.length}`);
    console.log(`Progression pages: ${progressionKeys.length}`);
    console.log(`AI chord pages: ${aiChordPages.length}`);
    console.log(`Sitemap URLs:   ${totalUrls}`);
    console.log(`llms.txt:       generated (${aiChordPages.length} chords referenced)`);
    console.log('Build complete!');
}

if (require.main === module) {
    main().catch(err => { console.error(err); process.exit(1); });
}

module.exports = {
    fetchGeneratedChords,
    generateChordLibrary,
    generateSongsPage,
    loadTemplates,
    generateLlmsTxt,
    minifyCSS,
    cleanMetadataText,
    formatChordPageDescription,
    formatChordPageSummary,
    formatChordPageTitle,
    truncateMetadataText,
};
