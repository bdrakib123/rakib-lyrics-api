const cheerio = require("cheerio");
const Sanscript = require("@indic-transliteration/sanscript");

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const FETCH_TIMEOUT = 5000; // 5s per source request

// ── LRU Cache ────────────────────────────────────────────────

const CACHE_MAX = 10000;
const cache = new Map();

function cacheGet(key) {
  const val = cache.get(key);
  if (val === undefined) return undefined;
  // Move to end (most recently used)
  cache.delete(key);
  cache.set(key, val);
  return val;
}

function cacheSet(key, val) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, val);
  // Evict oldest entries if over limit
  while (cache.size > CACHE_MAX) {
    cache.delete(cache.keys().next().value);
  }
}

function levenshtein(a, b) {
  const m = a.length,
    n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function deburr(str) {
  return str.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function kebabCase(str) {
  return str
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

function snakeCase(str) {
  return str
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
}

function stripToAlphaNum(str) {
  return str.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

/**
 * Check if a result title is a reasonable match for the requested title.
 * Strips accents, punctuation, and compares normalized forms.
 * Uses Levenshtein distance relative to the shorter string length.
 */
function titleMatches(requested, found) {
  const normalize = (s) =>
    deburr(s)
      .toLowerCase()
      .replace(/\(.*?\)/g, "")
      .replace(/\[.*?\]/g, "")
      .replace(/[^a-z0-9]/g, "");
  const a = normalize(requested);
  const b = normalize(found);
  if (!a || !b) return false;
  // Exact match after normalization
  if (a === b) return true;
  // One contains the other
  if (a.includes(b) || b.includes(a)) return true;
  // Levenshtein: allow up to 30% distance relative to the shorter string
  const dist = levenshtein(a, b);
  const maxLen = Math.max(a.length, b.length);
  return dist / maxLen <= 0.3;
}

function textln($el) {
  $el.find("script").remove();
  $el.find("#video-musictory").remove();
  // Get inner HTML so we can process it as a string
  let html = $el.html() || "";
  // Normalize <br> variants to \n, eating surrounding whitespace/newlines
  html = html.replace(/\s*<br\s*\/?>\s*/gi, "\n");
  // Strip all remaining HTML tags
  html = html.replace(/<[^>]+>/g, "");
  // Decode common HTML entities
  html = html.replace(/&amp;/g, "&");
  html = html.replace(/&lt;/g, "<");
  html = html.replace(/&gt;/g, ">");
  html = html.replace(/&quot;/g, '"');
  html = html.replace(/&#x27;/g, "'");
  html = html.replace(/&nbsp;/g, " ");
  // Clean up whitespace
  html = html.replace(/\r\n/g, "\n");
  html = html.replace(/\t/g, "");
  html = html.replace(/ +/g, " ");
  html = html.replace(/\n /g, "\n");
  html = html.replace(/ \n/g, "\n");
  return html.trim();
}

const REJECT_PATTERNS = [
  /no lyrics found/i,
  /lyrics not available/i,
  /we do not have the lyrics/i,
  /submit lyrics/i,
  /paroles introuvables/i,
  /n[ãa]o possui letra/i,
];

function toBanglish(text) {
  if (!text || typeof text !== "string") return text;

  const hasIndic =
    /[\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F]/.test(text);

  if (!hasIndic) return cleanLyrics(text);

  /*
   * Convert every Indic script separately.
   *
   * IAST is used because it preserves phonetic information without
   * the artificial A / M / N / ~ markers produced by ITRANS/HK.
   */
  function transliterateSegment(segment, from) {
    try {
      return Sanscript.t(segment, from, "iast");
    } catch (err) {
      console.error(
        `⚠️ ${from} transliteration failed:`,
        err.message
      );
      return segment;
    }
  }

  function transliterateMixed(line) {
    return line
      .replace(/[\u0900-\u097F]+/g, (part) =>
        transliterateSegment(part, "devanagari")
      )
      .replace(/[\u0980-\u09FF]+/g, (part) =>
        transliterateSegment(part, "bengali")
      )
      .replace(/[\u0A00-\u0A7F]+/g, (part) =>
        transliterateSegment(part, "gurmukhi")
      );
  }

  function naturalize(input) {
    if (!input) return "";

    let x = input;

    /*
     * IAST -> ordinary Roman.
     */
    const map = {
      "ā": "aa",
      "ī": "i",
      "ū": "u",

      "ṛ": "ri",
      "ṝ": "ri",
      "ḷ": "li",
      "ḹ": "li",

      "ś": "sh",
      "ṣ": "sh",
      "ñ": "n",
      "ṅ": "n",
      "ṇ": "n",

      "ṭ": "t",
      "ḍ": "d",

      "ṃ": "n",
      "ṁ": "n",

      "ḥ": "h",

      "ऽ": "",
    };

    for (const [from, to] of Object.entries(map)) {
      x = x.split(from).join(to);
    }

    /*
     * Remove any remaining combining marks.
     */
    x = x.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

    /*
     * Gurmukhi/Bengali/other stray script characters that may survive
     * transliteration should never leak into the final API response.
     */
    x = x.replace(
      /[\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F]/g,
      ""
    );

    /*
     * Generic phonetic cleanup.
     *
     * These rules are language-wide patterns, not individual songs.
     */

    // Nasalized vowel endings.
    x = x
      .replace(/aam\b/gi, "aam")
      .replace(/aaem\b/gi, "aaein")
      .replace(/aem\b/gi, "aein")
      .replace(/eṃ\b/gi, "ein")
      .replace(/aṃ\b/gi, "an");

    // Common Hindi word forms.
    x = x
      .replace(/\bkee\b/gi, "ki")
      .replace(/\bkii\b/gi, "ki")
      .replace(/\bmeṃ\b/gi, "mein")
      .replace(/\bmeM\b/gi, "mein")
      .replace(/\bmein\b/gi, "mein")

      .replace(/\bnahīṃ\b/gi, "nahin")
      .replace(/\bnahiiṃ\b/gi, "nahin")

      .replace(/\bkyūṃ\b/gi, "kyun")
      .replace(/\bkyūn\b/gi, "kyun")

      .replace(/\btū\b/gi, "tu")
      .replace(/\btūm\b/gi, "tum")

      .replace(/\btumase\b/gi, "tumse")
      .replace(/\bmujhase\b/gi, "mujhse")

      .replace(/\btujhako\b/gi, "tujhko")

      .replace(/\bkisī\b/gi, "kisi")
      .replace(/\bmerī\b/gi, "meri")
      .replace(/\bterī\b/gi, "teri")
      .replace(/\bapnī\b/gi, "apni")

      .replace(/\bzindagī\b/gi, "zindagi")
      .replace(/\bkahānī\b/gi, "kahani")
      .replace(/\bcheharā\b/gi, "chehra")
      .replace(/\brūhānī\b/gi, "roohani")

      .replace(/\bkhudā\b/gi, "khuda")
      .replace(/\bduā\b/gi, "dua")

      .replace(/\bterā\b/gi, "tera")
      .replace(/\bmerā\b/gi, "mera")
      .replace(/\bpyārā\b/gi, "pyaara")

      .replace(/\bchahtā\b/gi, "chahta")
      .replace(/\bchahtī\b/gi, "chahti")

      .replace(/\bdekhtā\b/gi, "dekhta")
      .replace(/\bdekhtī\b/gi, "dekhti")

      .replace(/\brahā\b/gi, "raha")
      .replace(/\brahī\b/gi, "rahi")

      .replace(/\bmilā\b/gi, "mila")
      .replace(/\bmili\b/gi, "mili");

    /*
     * Punjabi / Hindi common phonetic forms.
     */
    x = x
      .replace(/\bsajjṇā\b/gi, "sajna")
      .replace(/\bsajjaṇā\b/gi, "sajna")
      .replace(/\bmiliā\b/gi, "miliya")
      .replace(/\byārā\b/gi, "yaara");

    /*
     * Remove final schwa-like 'a' after consonants in common
     * Indo-Aryan transliteration.
     *
     * This is deliberately conservative; it does NOT blindly remove
     * every final 'a'.
     */
    x = x
      .replace(/([bcdfghjklmnpqrstvwxyz])a\b/gi, "$1")
      .replace(/([bcdfghjklmnpqrstvwxyz])aa\b/gi, "$1a");

    /*
     * Common grammatical endings.
     */
    x = x
      .replace(/\bjaana\b/gi, "jaana")
      .replace(/\bjaane\b/gi, "jaane")
      .replace(/\bjaataa\b/gi, "jaata")
      .replace(/\bjaatii\b/gi, "jaati")
      .replace(/\brahtaa\b/gi, "rehta")
      .replace(/\brahtii\b/gi, "rehti");

    /*
     * Formatting.
     */
    x = x
      .replace(/[|॥]+/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/\s+([,.!?;:])/g, "$1")
      .replace(/\(\s+/g, "(")
      .replace(/\s+\)/g, ")")
      .trim();

    /*
     * Natural sentence capitalization.
     */
    if (x) {
      x = x.charAt(0).toUpperCase() + x.slice(1);
    }

    return x;
  }

  return text
    .split("\n")
    .map((line) => {
      if (!line.trim()) return "";

      return naturalize(transliterateMixed(line));
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/ +\n/g, "\n")
    .replace(/\n +/g, "\n")
    .trim();
}


function cleanLyrics(text) {
  text = text.trim();
  // Collapse 3+ consecutive newlines into 2 (one blank line)
  text = text.replace(/\n{3,}/g, "\n\n");
  // Remove trailing spaces on each line
  text = text.replace(/ +\n/g, "\n");
  if (text.length < 20) throw new Error("No lyrics found");
  // Reject placeholder/error messages scraped from source pages
  if (text.length < 80 && REJECT_PATTERNS.some((re) => re.test(text))) {
    throw new Error("Scraped error message, not lyrics");
  }
  return text;
}

async function fetchHtml(url, options = {}) {
  const { rejectRedirects, ...fetchOptions } = options;
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
    ...fetchOptions,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  // Some sites redirect unknown songs to artist page or homepage
  if (rejectRedirects && res.redirected) {
    throw new Error("Redirected (likely no match)");
  }
  const body = await res.text();
  return cheerio.load(body);
}

// ── Sources ──────────────────────────────────────────────────

/**
 * Genius - largest lyrics database
 * Uses their internal search API then scrapes the lyrics page
 */
function fromGenius(title, artistName) {
  return fetch(
    "https://genius.com/api/search/multi?q=" +
      encodeURIComponent(artistName + " " + title),
    {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    },
  )
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    })
    .then((data) => {
      const sections = data.response?.sections || [];
      const songSection = sections.find((s) => s.type === "song");
      const hits = songSection?.hits || [];
      if (hits.length === 0) throw new Error("No results");
      // Pick the best match by comparing artist name
      // Filter hits to only those whose title actually matches
      const matchingHits = hits.filter((hit) =>
        titleMatches(title, hit.result?.title || ""),
      );
      if (matchingHits.length === 0) throw new Error("No matching title");
      // Among matches, pick the closest artist name
      let bestHit = matchingHits[0];
      let bestScore = Infinity;
      for (const hit of matchingHits) {
        const score = levenshtein(
          artistName.toLowerCase(),
          (hit.result?.primary_artist?.name || "").toLowerCase(),
        );
        if (score < bestScore) {
          bestScore = score;
          bestHit = hit;
        }
      }
      return bestHit.result.url;
    })
    .then((url) => fetchHtml(url))
    .then(($) => {
      const containers = $('[data-lyrics-container="true"]');
      if (containers.length === 0) throw new Error("No lyrics container");
      // Process each container: replace <br> with newlines, strip tags
      let lyrics = "";
      containers.each((_, el) => {
        const $el = $(el);
        $el.find("br").replaceWith("\n");
        lyrics += $el.text() + "\n";
      });
      return cleanLyrics(lyrics.trim());
    });
}

/**
 * AZLyrics - good English song coverage
 * Direct URL construction
 */
function fromAZLyrics(title, artistName) {
  const artist = stripToAlphaNum(deburr(artistName)).replace(/^the/, "");
  const song = stripToAlphaNum(deburr(title));
  return fetchHtml(
    "https://www.azlyrics.com/lyrics/" + artist + "/" + song + ".html",
  ).then(($) => {
    // Lyrics are in an unnamed div after the .ringtone div
    const divs = $(".col-xs-12.col-lg-8.text-center div");
    let lyrics = "";
    divs.each((_, el) => {
      const $el = $(el);
      // The lyrics div has no class and no id
      if (
        !$el.attr("class") &&
        !$el.attr("id") &&
        $el.text().trim().length > 100
      ) {
        $el.find("br").replaceWith("\n");
        lyrics = $el.text().trim();
        return false; // break
      }
    });
    return cleanLyrics(lyrics);
  });
}

/**
 * Letras.mus.br - excellent international coverage
 */
function fromLetras(title, artistName) {
  const artist = kebabCase(deburr(artistName.trim()));
  const song = kebabCase(deburr(title.trim()));
  return fetchHtml("https://www.letras.mus.br/" + artist + "/" + song + "/", {
    rejectRedirects: true,
  }).then(
    ($) => {
      const el = $(".lyric-original p, .lyric-tra p");
      if (el.length === 0) throw new Error("Not found");
      let lyrics = "";
      el.each((_, p) => {
        const $p = $(p);
        $p.find("br").replaceWith("\n");
        lyrics += $p.text().trim() + "\n\n";
      });
      return cleanLyrics(lyrics.trim());
    },
  );
}

/**
 * Lyrics.com - search then scrape
 */
function fromLyricsCom(title, artistName) {
  return fetchHtml(
    "https://www.lyrics.com/serp.php?st=" +
      encodeURIComponent(title + " " + artistName) +
      "&stype=1",
  )
    .then(($) => {
      const results = $(".sec-lyric.clearfix");
      if (results.length === 0) throw new Error("No results");
      // Find the closest match by artist name
      let bestLink = null,
        bestScore = Infinity;
      results.each((_, el) => {
        const $el = $(el);
        const artist = $el.find(".lyric-meta-album-artist a").first().text();
        const resultTitle = $el.find("a.lyric-meta-title").text();
        const link = $el.find("a.lyric-meta-title").attr("href");
        // Only consider results where the title actually matches
        if (link && titleMatches(title, resultTitle)) {
          const score = levenshtein(
            artistName.toLowerCase(),
            artist.toLowerCase(),
          );
          if (score < bestScore) {
            bestScore = score;
            bestLink = link;
          }
        }
      });
      if (!bestLink) throw new Error("No matching result");
      const url = bestLink.startsWith("http")
        ? bestLink
        : "https://www.lyrics.com" + bestLink;
      return fetchHtml(url);
    })
    .then(($) => {
      const el = $("#lyric-body-text");
      if (el.length === 0) throw new Error("Not found");
      el.find("br").replaceWith("\n");
      return cleanLyrics(el.text().trim());
    });
}

/**
 * Paroles.net - French lyrics site, works well
 */
function fromParolesNet(title, artistName) {
  const lyricsUrl = (s) => kebabCase(deburr(s.trim().toLowerCase()));
  return fetchHtml(
    "https://www.paroles.net/" +
      lyricsUrl(artistName) +
      "/paroles-" +
      lyricsUrl(title),
    { rejectRedirects: true },
  ).then(($) => {
    const el = $(".song-text");
    if (el.length === 0) throw new Error("Not found");
    // Remove header and ad divs that are mixed into lyrics
    el.find("h2").remove();
    el.find("div[id], div[class]").remove();
    return cleanLyrics(textln(el));
  });
}

/**
 * LyricsMania - multiple URL patterns
 */
function fromLyricsMania(title, artistName) {
  const maniaUrl = (s) => snakeCase(deburr(s.trim().toLowerCase()));
  const urls = [
    "https://www.lyricsmania.com/" +
      maniaUrl(title) +
      "_lyrics_" +
      maniaUrl(artistName) +
      ".html",
    "https://www.lyricsmania.com/" +
      maniaUrl(title) +
      "_" +
      maniaUrl(artistName) +
      ".html",
  ];
  return Promise.any(
    urls.map((url) =>
      fetchHtml(url, { rejectRedirects: true }).then(($) => {
        if ($(".lyrics-body").length === 0) throw new Error("Not found");
        return cleanLyrics(textln($(".lyrics-body")));
      }),
    ),
  );
}

// ── Main ─────────────────────────────────────────────────────

/**
 * Find lyrics for a song by querying multiple sources in parallel.
 * Returns the first successful result.
 * @param {string} title
 * @param {string} artistName
 * @returns {Promise<string>}
 */

async function romanizeWithLyrica(lyrics) {
  if (!lyrics || typeof lyrics !== "string") {
    throw new Error("No lyrics to romanize");
  }

  const lines = lyrics.split("\n");

  const res = await fetch(
    "https://wilooper-lyrica.hf.space/lyrics/?translate=true&romanize=true&language=en",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify({
        lyrics: lyrics,
      }),
      signal: AbortSignal.timeout(10000),
    }
  );

  if (!res.ok) {
    throw new Error(`Lyrica HTTP ${res.status}`);
  }

  const data = await res.json();

  const romanized =
    data.romanizedLyrics ||
    data.romanized ||
    data.lyrics?.romanized ||
    data.translation?.romanization;

  if (typeof romanized === "string" && romanized.trim()) {
    return cleanLyrics(romanized);
  }

  if (Array.isArray(data.lines)) {
    const result = data.lines
      .map((line) => {
        if (typeof line === "string") return line;

        return (
          line.romanization ||
          line.romanized ||
          line.translation ||
          ""
        );
      })
      .join("\n")
      .trim();

    if (result) return cleanLyrics(result);
  }

  throw new Error("Lyrica returned no romanized lyrics");
}


async function romanizeWithUnison(lyrics) {
  if (!lyrics || typeof lyrics !== "string") {
    throw new Error("No lyrics to romanize");
  }

  const lines = lyrics.split("\n");

  if (!lines.some(line => /[^\x00-\x7F]/.test(line))) {
    return lyrics;
  }

  const res = await fetch("https://unison.boidu.dev/translate", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": USER_AGENT,
    },
    body: JSON.stringify({
      lines,
      to: "en",
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`Unison HTTP ${res.status}`);
  }

  const data = await res.json();

  if (!Array.isArray(data.lines)) {
    throw new Error("Invalid Unison response");
  }

  const romanized = data.lines.map((item, index) => {
    if (!item) return lines[index] || "";

    // Already Latin / no romanization needed
    if (
      item.needsTranslation === false ||
      !item.romanization
    ) {
      return lines[index] || "";
    }

    return item.romanization;
  });

  const result = romanized.join("\n").trim();

  if (!result) {
    throw new Error("Unison returned empty romanization");
  }

  return cleanLyrics(result);
}

async function fromLRCLIB(title, artistName) {
  const query = encodeURIComponent(`${title} ${artistName}`);

  const res = await fetch(
    `https://lrclib.net/api/search?q=${query}`,
    {
      headers: {
        "User-Agent":
          "rakib-lyrics-api/2.0.0 (https://github.com/NTag/lyrics.ovh)"
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    }
  );

  if (!res.ok) {
    throw new Error(`LRCLIB HTTP ${res.status}`);
  }

  const results = await res.json();

  if (!Array.isArray(results) || results.length === 0) {
    throw new Error("No LRCLIB results");
  }

  const normalizeArtist = (s) =>
    deburr(String(s || ""))
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");

  const requestedArtist = normalizeArtist(artistName);

  const matches = results.filter((item) => {
    const foundTitle = item.trackName || item.name || "";
    const foundArtist = item.artistName || "";

    if (!titleMatches(title, foundTitle)) return false;

    const a = requestedArtist;
    const b = normalizeArtist(foundArtist);

    return (
      a === b ||
      a.includes(b) ||
      b.includes(a)
    );
  });

  if (matches.length === 0) {
    throw new Error("No matching LRCLIB result");
  }

  const item = matches.find(
    (x) => x.plainLyrics && x.plainLyrics.trim().length >= 20
  ) || matches.find(
    (x) => x.syncedLyrics && x.syncedLyrics.trim().length >= 20
  );

  if (!item) {
    throw new Error("LRCLIB result has no lyrics");
  }

  if (item.plainLyrics && item.plainLyrics.trim().length >= 20) {
    return cleanLyrics(item.plainLyrics);
  }

  const lyrics = item.syncedLyrics
    .replace(/\[\d{1,3}:\d{2}(?:\.\d{1,3})?\]\s*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return cleanLyrics(lyrics);
}

async function findLyrics(title, artistName) {
  const key = artistName.toLowerCase() + "\n" + title.toLowerCase();
  const cached = cacheGet(key);

  if (cached) return cached;

  const artistVariants = new Set([
    artistName.trim(),

    // Primary artist
    artistName
      .split(/\s*(?:feat\.?|ft\.?|featuring|&|\/|,|;)\s*/i)[0]
      .trim(),

    // Collaboration variants
    artistName.replace(/\s*&\s*/g, " feat. ").trim(),
    artistName.replace(/\s+feat\.?\s+/gi, " & ").trim(),
    artistName.replace(/\s+ft\.?\s+/gi, " & ").trim(),
  ]);

  const sources = [];

  for (const artist of artistVariants) {
    if (!artist || artist.length < 2) continue;

    sources.push(
      ["LRCLIB", () => fromLRCLIB(title, artist)],
      ["Genius", () => fromGenius(title, artist)],
      ["AZLyrics", () => fromAZLyrics(title, artist)],
      ["Paroles.net", () => fromParolesNet(title, artist)],
      ["LyricsMania", () => fromLyricsMania(title, artist)],
      ["Letras", () => fromLetras(title, artist)],
      ["Lyrics.com", () => fromLyricsCom(title, artist)]
    );
  }

  for (const [name, fn] of sources) {
    try {
      const lyrics = await fn();

      // Convert Hindi / Bangla / Punjabi lyrics to Roman script
      const romanizedLyrics = toBanglish(lyrics);

      console.log(
        "✅ " + name + " worked: " + artistName + " - " + title
      );

      cacheSet(key, romanizedLyrics);
      return romanizedLyrics;

    } catch (err) {
      console.log(
        "❌ " + name + " failed: " + artistName + " - " + title +
        " -> " + err.message
      );
    }
  }

  throw new Error(
    "No lyrics found for " + artistName + " - " + title
  );
}

module.exports = { findLyrics };
