'use strict';

// Box art from the libretro-thumbnails project (one GitHub repository per system, files named
// after No-Intro / Redump titles). Plain ES5: the phone page inlines these functions too.

/** GameStation console -> libretro-thumbnails repositories, best first. */
var COVER_REPOS = {
    nes: ['Nintendo_-_Nintendo_Entertainment_System'],
    snes: ['Nintendo_-_Super_Nintendo_Entertainment_System'],
    gb: ['Nintendo_-_Game_Boy', 'Nintendo_-_Game_Boy_Color'],
    gbc: ['Nintendo_-_Game_Boy_Color', 'Nintendo_-_Game_Boy'],
    sms: ['Sega_-_Master_System_-_Mark_III'],
    gg: ['Sega_-_Game_Gear'],
    genesis: ['Sega_-_Mega_Drive_-_Genesis'],
    gba: ['Nintendo_-_Game_Boy_Advance'],
    a26: ['Atari_-_2600'],
    a78: ['Atari_-_7800'],
    pce: ['NEC_-_PC_Engine_-_TurboGrafx_16'],
    vb: ['Nintendo_-_Virtual_Boy'],
    ws: ['Bandai_-_WonderSwan', 'Bandai_-_WonderSwan_Color'],
    ngp: ['SNK_-_Neo_Geo_Pocket', 'SNK_-_Neo_Geo_Pocket_Color'],
    ps1: ['Sony_-_PlayStation'],
    nds: ['Nintendo_-_Nintendo_DS'],
    n64: ['Nintendo_-_Nintendo_64']
};

/** The ROM's file name without its extension. */
function coverStem(name) {
    return String(name).replace(/\.[A-Za-z0-9]{1,4}$/, '');
}

/** libretro replaces these characters in thumbnail names with an underscore. */
function coverFileName(title) {
    return String(title).replace(/[&*\/:`<>?\\|"]/g, '_');
}

/** A title for comparing: no (tags) or [tags], no article, letters and digits only. */
function coverKey(title) {
    var t = String(title).toLowerCase().replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
    t = t.replace(/^\s*the\s+/, ' ').replace(/,\s*the\b/, ' ').replace(/&/g, ' and ');
    return t.replace(/[^a-z0-9]+/g, ' ').replace(/^\s+|\s+$/g, '');
}

/** The (tags) of a No-Intro name, lowercased: regions, revisions, languages. */
function coverTags(title) {
    var out = [], m, re = /\(([^)]*)\)/g;
    while ((m = re.exec(String(title)))) out.push(m[1].toLowerCase());
    return out;
}

/**
 * The best box art in `names` (thumbnail file names without .png) for a ROM file name:
 * the exact name, else the same title preferring shared tags (region first), fewer extra tags,
 * and no "Beta"/"Proto"/"Demo". null when no title matches.
 */
function coverBest(names, romName) {
    var stem = coverStem(romName), exact = coverFileName(stem), key = coverKey(stem), tags = coverTags(stem);
    var best = null, score = -1e9, i, j;
    for (i = 0; i < names.length; i++) {
        if (names[i] === exact) return names[i];
        if (coverKey(names[i]) !== key || !key) continue;
        var t = coverTags(names[i]), s = 0;
        for (j = 0; j < t.length; j++) {
            if (tags.indexOf(t[j]) >= 0) s += j === 0 ? 20 : 5;
            else s -= 2;
            if (/beta|proto|demo|sample|kiosk/.test(t[j])) s -= 30;
        }
        if (/usa|europe|world/.test(t[0] || '')) s += 1;
        if (s > score) { score = s; best = names[i]; }
    }
    return best;
}

/** raw.githubusercontent.com URL of one box art. */
function coverUrl(repo, title) {
    return 'https://raw.githubusercontent.com/libretro-thumbnails/' + repo + '/master/Named_Boxarts/' +
        encodeURIComponent(coverFileName(title)).replace(/%2F/g, '/') + '.png';
}

/** GitHub API URL listing every file of a repository (the index for coverBest). */
function coverIndexUrl(repo) {
    return 'https://api.github.com/repos/libretro-thumbnails/' + repo + '/git/trees/master?recursive=1';
}

/** Box art names (without .png) from a GitHub tree listing. */
function coverIndex(tree) {
    var out = [], list = tree && tree.tree || [], i, p;
    for (i = 0; i < list.length; i++) {
        p = list[i].path || '';
        if (p.indexOf('Named_Boxarts/') === 0 && /\.png$/i.test(p)) out.push(p.slice(14, -4));
    }
    return out;
}

module.exports = {COVER_REPOS: COVER_REPOS, coverStem: coverStem, coverFileName: coverFileName, coverKey: coverKey,
    coverTags: coverTags, coverBest: coverBest, coverUrl: coverUrl, coverIndexUrl: coverIndexUrl, coverIndex: coverIndex};
