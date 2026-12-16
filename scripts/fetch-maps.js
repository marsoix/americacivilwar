#!/usr/bin/env node
/**
 * Multi-source ingest for the Civil War Military Maps Archive.
 *
 * Sources (all open, no key required):
 *   1. Library of Congress
 *      - The "Civil War Maps" digital collection (/collections/civil-war-maps/)
 *      - Civil War map searches on the maps portal (adds items outside the collection)
 *      - loc.gov sits behind bot protection on some networks: the script tries
 *        direct access first and falls back to LOC_PROXY_PREFIX (default
 *        https://r.jina.ai/) automatically. Set LOC_PROXY_PREFIX to force it.
 *   2. Wikimedia Commons API - Civil War map categories, walked recursively
 *      through up to 3 levels of subcategories, with prop=imageinfo for direct
 *      image URLs (800px thumb + original).
 *   3. Internet Archive advancedsearch - Civil War map image items (David
 *      Rumsey map collection and related), with per-item metadata lookups so
 *      fullImageUrl is a real image file and cover/text-page items are dropped.
 *
 * Deduplication:
 *   - by dataset ID (source-prefixed) and by image URL (always)
 *   - by normalized title across DIFFERENT sources (so the same map digitized
 *     by two repositories is only kept once; the first source wins)
 *
 * Output:
 *   src/data/maps.json - records: id, title, date, location,
 *     theater_or_campaign, description, thumbUrl, fullImageUrl,
 *     locSourceUrl, source
 *   used-ids.json - every dataset ID included in this site, so future
 *     satellite archives can exclude them.
 *
 * Env knobs: MAX_MAPS (15000 hard cap), LOC_PROXY_PREFIX, LOC_PAGE_DELAY_MS,
 *   COMMONS_MAX_DEPTH (3), COMMONS_MAX_CATEGORIES (700), COMMONS_DELAY_MS,
 *   IA_QUERY, IA_CONCURRENCY, IA_DELAY_MS.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { US_STATES } from '../src/lib/maps.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'src', 'data');
const MAPS_FILE = path.join(DATA_DIR, 'maps.json');
const USED_IDS_FILE = path.join(ROOT, 'used-ids.json');

/* Cloudflare Pages free plan: keep well under 20,000 output files. */
const MAX_MAPS = Number(process.env.MAX_MAPS) || 15000;
const LOC_PROXY = process.env.LOC_PROXY_PREFIX || 'https://r.jina.ai/';
const LOC_PAGE_DELAY_MS = Number(process.env.LOC_PAGE_DELAY_MS ?? 400);
const LOC_MAX_PAGES_PER_PASS = Number(process.env.LOC_MAX_PAGES_PER_PASS) || 120;

const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
const COMMONS_DELAY_MS = Number(process.env.COMMONS_DELAY_MS ?? 120);
const COMMONS_MAX_DEPTH = Number(process.env.COMMONS_MAX_DEPTH ?? 3);
const COMMONS_MAX_CATEGORIES = Number(process.env.COMMONS_MAX_CATEGORIES) || 700;

const IA_SEARCH = 'https://archive.org/advancedsearch.php';
const IA_QUERY =
  process.env.IA_QUERY ||
  'mediatype:image AND title:(map*) AND (civil war OR "war of the rebellion" OR subject:("U.S. Civil War"))';
const IA_ROWS = 500;
const IA_CONCURRENCY = Number(process.env.IA_CONCURRENCY) || 6;
const IA_DELAY_MS = Number(process.env.IA_DELAY_MS ?? 40);

const USER_AGENT =
  'CivilWarMapsArchive/1.0 (+https://americacivilwar.vintagemaps.online; historical map research archive; node)';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* Shared fetch helpers                                                */
/* ------------------------------------------------------------------ */

async function fetchText(url, { headers = {}, attempt = 1, maxAttempts = 4 } = {}) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return await res.text();
  } catch (err) {
    if (attempt >= maxAttempts) throw err;
    await sleep(attempt * 3000);
    return fetchText(url, { headers, attempt: attempt + 1, maxAttempts });
  }
}

async function fetchJson(url, options = {}) {
  const text = await fetchText(url, options);
  const start = text.indexOf('{');
  if (start < 0) throw new Error('response did not contain JSON');
  return JSON.parse(text.slice(start));
}

/* ------------------------------------------------------------------ */
/* Cleaning / normalization                                            */
/* ------------------------------------------------------------------ */

const TITLE_CASE_EXCEPTIONS = new Set(['of', 'the', 'and', 'in', 'at', 'on', 'for', 'to', 'a', 'an']);

function titleCase(value) {
  return String(value)
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((word, index) =>
      index > 0 && TITLE_CASE_EXCEPTIONS.has(word) ? word : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(' ');
}

function stripHtml(value) {
  return String(value ?? '')
    .replace(/<ref[^>]*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\{\{[^{}]*\}\}/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function truncateText(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(' '))}…`;
}

/** Cross-source duplicate detector for titles. */
function normalizeTitle(raw) {
  let t = String(raw || '')
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/_/g, ' ')
    .replace(/\bloc\s*\d{4,}\b/g, ' ')
    .replace(/\b(lccn|locid|gmd)\b/g, ' ')
    .replace(/\((?:restored|cropped|crop|retouched|enhanced|colourised|colorised|detail|scan|upload|version|digitally)[^()]*\)/g, ' ');
  t = t.replace(/[^a-z0-9]+/g, ' ').trim();
  const tokens = t
    .split(/\s+/)
    .filter((word) => word && word !== 'the' && !/^(1[5-9]\d\d|20\d\d)$/.test(word));
  return tokens.join(' ');
}

function collectYears(...texts) {
  const raw = texts.filter(Boolean).join(' ');
  return [...new Set([...raw.matchAll(/\b(1[5-9]\d\d|20\d\d)\b/g)].map((m) => Number(m[1])))];
}

/** Prefer 1861-1865; collapse ranges; ignore modern (upload) years. */
function pickDate(years, { preferCivilWar = true } = {}) {
  const civil = years.filter((y) => y >= 1861 && y <= 1865).sort((a, b) => a - b);
  if (preferCivilWar && civil.length > 1) {
    return civil[0] === civil[civil.length - 1] ? String(civil[0]) : `${civil[0]}-${civil[civil.length - 1]}`;
  }
  if (preferCivilWar && civil.length === 1) return String(civil[0]);
  const historic = years.filter((y) => y < 2000).sort((a, b) => a - b);
  if (historic.length) return String(historic[0]);
  return 'Undated';
}

function inferLocation(...texts) {
  const haystack = texts.filter(Boolean).join(' ').toLowerCase();
  const found = [];
  for (const state of US_STATES) {
    const re = new RegExp(`\\b${state.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(haystack) && !found.includes(state)) found.push(state);
    if (found.length >= 4) break;
  }
  return found.length ? found.join(', ') : 'United States';
}

const CAMPAIGN_RULES = [
  [/\bgettysburg\b/i, 'Gettysburg Campaign'],
  [/\bantietam\b|\bsharpsburg\b/i, 'Maryland Campaign'],
  [/\bbull run\b|\bmanassas\b/i, 'Bull Run Campaign'],
  [/\bpeninsula campaign\b|\bseven days\b/i, 'Peninsula Campaign'],
  [/\bchancellorsville\b/i, 'Chancellorsville Campaign'],
  [/\bfredericksburg\b/i, 'Fredericksburg Campaign'],
  [/\bvicksburg\b/i, 'Vicksburg Campaign'],
  [/\bchickamauga\b/i, 'Chickamauga Campaign'],
  [/\bshiloh\b|\bpittsburg landing\b/i, 'Shiloh Campaign'],
  [/\bstones river\b|\bmurfrees?boro\b/i, 'Stones River Campaign'],
  [/\bchattanooga\b/i, 'Chattanooga Campaign'],
  [/\bwilderness\b/i, 'Overland Campaign'],
  [/\bspotsylvania\b/i, 'Spotsylvania Campaign'],
  [/\bpetersburg\b|\bsiege of richmond\b/i, 'Siege of Petersburg'],
  [/\bshenandoah\b|\bvalley campaign\b/i, 'Shenandoah Valley Campaign'],
  [/\bnashville\b|\bfranklin\b/i, 'Franklin-Nashville Campaign'],
  [/\batlanta campaign\b/i, 'Atlanta Campaign'],
  [/\bsherman\b/i, 'Sherman’s March'],
  [/\bport hudson\b|\bnew orleans\b|\bmobile\b|\bfarragut\b/i, 'Lower Seaboard Operations'],
];

const THEATER_RULES = [
  [/\bmissouri\b|\barkansas\b|\bkansas\b|\bindian territory\b|\btexas\b|\boklahoma\b/i, 'Trans-Mississippi Theater'],
  [/\bkentucky\b|\btennessee\b|\bmississippi\b|\balabama\b|\bgeorgia\b|\blouisiana\b/i, 'Western Theater'],
  [
    /\bvirginia\b|\bmaryland\b|\bpennsylvania\b|\bwest virginia\b|\bnorth carolina\b|\bsouth carolina\b|\bdelaware\b|\bwashington\b/i,
    'Eastern Theater',
  ],
];

function theaterOrCampaign(...texts) {
  const haystack = texts.filter(Boolean).join(' ');
  for (const [pattern, label] of CAMPAIGN_RULES) {
    if (pattern.test(haystack)) return label;
  }
  for (const [pattern, label] of THEATER_RULES) {
    if (pattern.test(haystack)) return label;
  }
  return 'American Civil War';
}

const SOURCE_SENTENCES = {
  loc: 'Digitized by the Library of Congress.',
  commons: 'Digitized scan preserved on Wikimedia Commons; the Commons file page records the original holding institution and license.',
  ia: 'Digitized in the Internet Archive map collections.',
};

function buildDescription({ title, date, location, campaign, source, extra = '' }) {
  const period = date && date !== 'Undated' ? ` (${date})` : '';
  const place =
    location && location !== 'United States' ? ` Geographic coverage: ${location}.` : ' Geographic coverage: United States.';
  const campaignText =
    campaign && campaign !== 'American Civil War' ? ` Associated with the ${campaign}.` : '';
  const note = extra ? ` ${extra}` : '';

  return truncateText(
    `Historic Civil War military map: ${title}${period}.${place}${campaignText}${note} ` +
      `${SOURCE_SENTENCES[source] || ''} A high-resolution scan for military history research, classroom study, and nineteenth-century cartography scholarship.`,
    900,
  );
}

/* ------------------------------------------------------------------ */
/* Ingest pipeline (dedup + caps)                                      */
/* ------------------------------------------------------------------ */

function createIngest(maxMaps) {
  const records = [];
  const seenIds = new Set();
  const seenUrls = new Set();
  const titleOwner = new Map();
  const stats = {
    loc: { fetched: 0, added: 0, dupId: 0, dupUrl: 0, dupTitle: 0 },
    commons: { fetched: 0, added: 0, dupId: 0, dupUrl: 0, dupTitle: 0 },
    ia: { fetched: 0, added: 0, dupId: 0, dupUrl: 0, dupTitle: 0, filtered: 0 },
  };

  return {
    records,
    stats,
    isFull: () => records.length >= maxMaps,
    hasId: (id) => seenIds.has(id),
    add(record, source) {
      const bucket = stats[source];
      bucket.fetched += 1;
      if (!record) return false;
      if (records.length >= maxMaps) return false;
      if (!record.id || seenIds.has(record.id)) {
        bucket.dupId += 1;
        return false;
      }
      if (!record.thumbUrl || !record.fullImageUrl) return false;
      if (seenUrls.has(record.thumbUrl) || seenUrls.has(record.fullImageUrl)) {
        bucket.dupUrl += 1;
        return false;
      }
      const key = normalizeTitle(record.title);
      const owner = titleOwner.get(key);
      if (owner && owner !== source) {
        bucket.dupTitle += 1;
        return false;
      }
      if (!owner && key) titleOwner.set(key, source);

      seenIds.add(record.id);
      seenUrls.add(record.thumbUrl);
      seenUrls.add(record.fullImageUrl);
      records.push(record);
      bucket.added += 1;
      return true;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Source 1: Library of Congress                                       */
/* ------------------------------------------------------------------ */

const LOC_PASSES = [
  { name: 'collection:civil-war-maps', path: (sp) => `/collections/civil-war-maps/?fo=json&c=50&sp=${sp}` },
  { name: 'search:civil war military map', path: (sp) => `/maps/?q=${encodeURIComponent('civil war military map')}&fo=json&c=50&sp=${sp}` },
  { name: 'search:civil war map', path: (sp) => `/maps/?q=${encodeURIComponent('civil war map')}&fo=json&c=50&sp=${sp}` },
  { name: 'search:war of the rebellion map', path: (sp) => `/maps/?q=${encodeURIComponent('war of the rebellion map')}&fo=json&c=50&sp=${sp}` },
];

let locMode = process.env.LOC_PROXY_PREFIX ? 'proxy' : 'direct';

async function locFetchJson(locPath) {
  const target = `https://www.loc.gov${locPath}`;
  if (locMode === 'direct') {
    try {
      const payload = await fetchJson(target, {
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        maxAttempts: 1,
      });
      if (payload?.exception) throw new Error(`LOC API exception: ${payload.exception}`);
      return payload;
    } catch (err) {
      console.log(`  loc.gov direct blocked (${err.message}); switching to proxy ${LOC_PROXY}`);
      locMode = 'proxy';
    }
  }
  const payload = await fetchJson(`${LOC_PROXY}${target}`, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    maxAttempts: 3,
  });
  if (payload?.data && typeof payload.data.content === 'string') {
    const inner = payload.data.content;
    const innerStart = inner.indexOf('{');
    if (innerStart >= 0) {
      const unwrapped = JSON.parse(inner.slice(innerStart));
      return unwrapped;
    }
  }
  return payload;
}

function locItemId(item) {
  const match = String(item.id || '').match(/\/item\/([^/?#]+)/i);
  return match ? decodeURIComponent(match[1]).replace(/\/+$/, '') : null;
}

function cleanStrings(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list
    .map((entry) => (typeof entry === 'string' ? entry : entry?.title || entry?.name || ''))
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function cleanLocLocation(item) {
  const raw = [...cleanStrings(item.location), ...cleanStrings(item.item?.location)];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    let value = String(entry)
      .replace(/\s*--\s*/g, ', ')
      .replace(/\s*\((?:u\.?s\.?|united states)\)\s*/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!value) continue;
    if (/civil war,?\s*1861/i.test(value)) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(titleCase(value));
  }
  return out.length ? out.join(', ') : 'United States';
}

function isCivilWarRelated(text) {
  return /\bcivil war\b|\bconfederat|\bunion army\b|\bwar of the rebellion\b|1861\s*[-–to]+\s*1865/i.test(text);
}

function locImages(item) {
  const urls = cleanStrings(item.image_url)
    .map((url) => url.split('#')[0].trim())
    .filter((url) => /^https?:\/\//i.test(url));
  const unique = [...new Set(urls)];
  if (!unique.length) return null;

  const iiif = unique.filter((url) => url.includes('/image-services/iiif/'));
  const thumb =
    iiif.find((url) => /\/full\/pct:25\//.test(url)) ||
    iiif.find((url) => /\/full\/pct:12\.5\//.test(url)) ||
    iiif[iiif.length - 1] ||
    unique[0];
  const full = iiif.some((url) => url === thumb)
    ? thumb.replace(/\/full\/[^/]+\/0\/default\.jpg$/i, '/full/full/0/default.jpg')
    : thumb;
  return { thumbUrl: thumb, fullImageUrl: full };
}

function locRecord(item) {
  const id = locItemId(item);
  if (!id) return null;
  const images = locImages(item);
  if (!images) return null;

  const haystack = [
    ...cleanStrings(item.title),
    ...cleanStrings(item.subject),
    ...cleanStrings(item.description),
    ...cleanStrings(item.campaigns),
  ].join(' ');
  if (!isCivilWarRelated(haystack)) return null;

  const title = cleanStrings(item.title)[0] || 'Untitled Civil War map';
  const date = pickDate(collectYears(...cleanStrings(item.date), ...cleanStrings(item.dates)));
  const location = cleanLocLocation(item);
  const campaign = theaterOrCampaign(haystack, location);

  return {
    id,
    title,
    date,
    location,
    theater_or_campaign: campaign,
    description: buildDescription({ title, date, location, campaign, source: 'loc' }),
    thumbUrl: images.thumbUrl,
    fullImageUrl: images.fullImageUrl,
    locSourceUrl: `https://www.loc.gov/item/${encodeURIComponent(id)}/`,
    source: 'loc',
  };
}

async function fetchLoc(ingest) {
  const perPass = [];
  const pageSize = 50;
  for (const pass of LOC_PASSES) {
    let passAdded = 0;
    let totalPages = null;
    let skippedPages = 0;

    for (let sp = 1; sp <= LOC_MAX_PAGES_PER_PASS; sp += 1) {
      if (ingest.isFull()) break;

      // LOC (often via the proxy) intermittently truncates JSON or 404s a
      // valid page under load: retry each page, then skip it and carry on.
      let payload = null;
      let failure = null;
      for (let attempt = 1; attempt <= 3 && !payload; attempt += 1) {
        try {
          payload = await locFetchJson(pass.path(sp));
        } catch (err) {
          failure = err;
          if (attempt < 3) await sleep(attempt * 5000);
        }
      }
      if (!payload) {
        if (sp === 1) {
          console.warn(`  ! pass "${pass.name}" unavailable after retries (${failure?.message})`);
          break;
        }
        skippedPages += 1;
        console.warn(`  ! pass "${pass.name}" page ${sp} skipped after retries (${failure?.message})`);
        continue;
      }
      if (payload?.exception) {
        if (sp === 1) {
          console.warn(`  ! pass "${pass.name}" unavailable (LOC: ${payload.exception})`);
          break;
        }
        skippedPages += 1;
        console.warn(`  ! pass "${pass.name}" page ${sp} skipped (LOC: ${payload.exception})`);
        continue;
      }

      const results = Array.isArray(payload.results) ? payload.results : [];
      const pagination = payload.pagination || {};
      if (totalPages === null && pagination.total) totalPages = Number(pagination.total);

      let added = 0;
      for (const item of results) {
        if (ingest.add(locRecord(item), 'loc')) added += 1;
        if (ingest.isFull()) break;
      }
      passAdded += added;

      const available = pagination.of ? ` of ${pagination.of}` : '';
      console.log(
        `  [loc ${pass.name}] page ${totalPages ? `${sp}/${totalPages}` : sp}: ` +
          `${results.length} results, +${added} new${available}`,
      );

      if (!results.length || results.length < pageSize) break;
      if (totalPages && sp >= totalPages) break;
      await sleep(LOC_PAGE_DELAY_MS);
    }
    perPass.push({ pass: pass.name, added: passAdded, skipped: skippedPages });
  }
  return perPass;
}

/* ------------------------------------------------------------------ */
/* Source 2: Wikimedia Commons                                         */
/* ------------------------------------------------------------------ */

/* Categories that were requested but do not exist on Commons:
 *   Category:Battle maps of the American Civil War        (missing)
 *   Category:Military maps of the American Civil War      (missing)
 *   Category:Civil War maps in the Library of Congress    (missing)
 * The roots below are the requested root plus the real equivalents. */
const COMMONS_ROOTS = [
  'Category:Maps of the American Civil War',
  'Category:Maps of battles of the American Civil War',
  'Category:Old maps of the American Civil War',
  'Category:Civil War maps of Henrico County, Virginia',
];

const COMMONS_ALLOWED_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/tiff',
  'image/gif',
  'image/svg+xml',
  'image/webp',
]);
const COMMONS_NON_MAP_TITLE =
  /(logo|icon|coat of arms|flag of|insignia|emblem|badge|barnstar|placeholder|stub|qrcode|barcode)/i;

async function commonsApi(params, attempt = 1) {
  const search = new URLSearchParams({
    action: 'query',
    format: 'json',
    maxlag: '5',
    ...params,
  });
  try {
    const payload = await fetchJson(`${COMMONS_API}?${search}`, { maxAttempts: 3 });
    if (payload?.error) throw new Error(payload.error.code || 'api error');
    return payload;
  } catch (err) {
    if (attempt >= 3) throw err;
    await sleep(4000 * attempt);
    return commonsApi(params, attempt + 1);
  }
}

function cleanCommonsTitle(rawTitle) {
  let t = String(rawTitle || '')
    .replace(/^File:/i, '')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/_/g, ' ')
    .trim();
  // British Library Mechanical Curator pattern: "NNN of 'Book title' (id)"
  const plate = t.match(/^(\d+)\s+of\s+'(.+?)'\s*(?:\(\d+\))?$/);
  if (plate) t = `${plate[2]} (map plate ${plate[1]})`;
  t = t
    .replace(/\s*\(\d{6,}\)\s*$/, '')
    .replace(/\s+LOC\s*\d{4,}\s*$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return t || 'Untitled Civil War map';
}

function commonsRecord(page) {
  const ii = (page.imageinfo || [])[0];
  if (!ii || page.ns !== 6) return null;

  const mime = String(ii.mime || '').toLowerCase();
  if (!COMMONS_ALLOWED_MIME.has(mime)) return null; // drops PDFs without images, DjVu, audio, video
  if (Math.max(Number(ii.width) || 0, Number(ii.height) || 0) < 400) return null; // icons, badges

  const title = cleanCommonsTitle(page.title);
  if (COMMONS_NON_MAP_TITLE.test(title)) return null;

  const meta = ii.extmetadata || {};
  const desc = truncateText(
    stripHtml(meta.ImageDescription?.value || '').replace(/^View this map on the BL Georeferencer service\.?/i, ''),
    260,
  );
  const titleYears = collectYears(title, desc);
  const uploaded = collectYears(meta.DateTimeOriginal?.value).filter((y) => y < 2000);
  const date = pickDate([...titleYears, ...uploaded]);
  const location = inferLocation(title, desc, meta.Categories?.value || '');
  const campaign = theaterOrCampaign(title, desc, location);

  return {
    id: `commons-${page.pageid}`,
    title,
    date,
    location,
    theater_or_campaign: campaign,
    description: buildDescription({ title, date, location, campaign, source: 'commons', extra: desc }),
    thumbUrl: String(ii.thumburl || '').split('?')[0],
    fullImageUrl: String(ii.url || '').split('?')[0],
    locSourceUrl: String(ii.descriptionurl || '').split('?')[0],
    source: 'commons',
  };
}

async function fetchCommons(ingest) {
  const visited = new Set();
  const queue = COMMONS_ROOTS.map((title) => ({ title, depth: 0 }));
  let categories = 0;

  console.log('\nWikimedia Commons: walking categories (depth <= ' + COMMONS_MAX_DEPTH + ')');
  const rootsInfo = await commonsApi({
    prop: 'info',
    titles: COMMONS_ROOTS.join('|'),
  });
  for (const page of Object.values(rootsInfo?.query?.pages || {})) {
    if (page.missing !== undefined) console.log(`  ! requested category missing: ${page.title}`);
  }

  while (queue.length && !ingest.isFull()) {
    if (categories >= COMMONS_MAX_CATEGORIES) {
      console.warn(`  ! category budget (${COMMONS_MAX_CATEGORIES}) reached; stopping the walk`);
      break;
    }
    const { title, depth } = queue.shift();
    if (visited.has(title)) continue;
    visited.add(title);
    categories += 1;

    // 1. subcategories
    let subcats = [];
    let cmcontinue;
    do {
      const payload = await commonsApi({
        list: 'categorymembers',
        cmtitle: title,
        cmtype: 'subcat',
        cmlimit: '500',
        ...(cmcontinue ? { cmcontinue } : {}),
      });
      const members = payload?.query?.categorymembers || [];
      subcats.push(...members.map((m) => m.title));
      cmcontinue = payload?.continue?.cmcontinue;
    } while (cmcontinue);

    if (depth < COMMONS_MAX_DEPTH) {
      for (const sub of subcats) {
        if (!visited.has(sub)) queue.push({ title: sub, depth: depth + 1 });
      }
    }

    // 2. files in this category
    let gcmcontinue;
    let fileCount = 0;
    do {
      const payload = await commonsApi({
        generator: 'categorymembers',
        gcmtitle: title,
        gcmtype: 'file',
        gcmlimit: '500',
        ...(gcmcontinue ? { gcmcontinue } : {}),
        prop: 'imageinfo',
        iiprop: 'url|size|mime|extmetadata',
        iiurlwidth: '800',
      });
      const pages = Object.values(payload?.query?.pages || {});
      let added = 0;
      for (const page of pages) {
        if (ingest.add(commonsRecord(page), 'commons')) added += 1;
        if (ingest.isFull()) break;
      }
      fileCount += pages.length;
      gcmcontinue = payload?.continue?.gcmcontinue;
      if (ingest.isFull()) break;
    } while (gcmcontinue);

    if (fileCount) {
      console.log(`  [commons] ${title} (depth ${depth}): ${fileCount} files, running total ${ingest.records.length}`);
    }
    await sleep(COMMONS_DELAY_MS);
  }
  return { categories: visited.size };
}

/* ------------------------------------------------------------------ */
/* Source 3: Internet Archive                                          */
/* ------------------------------------------------------------------ */

const IA_TEXT_PAGE_TITLE = /^\s*\(\s*(text|index|title|covers|cover|contents|list|frontispiece|back|pictorial title)/i;
/** IA mirrors of Library of Congress scans, e.g. loc-civil-war-maps-99439201-... */
const IA_LOC_MIRROR_PREFIX = /^loc-civil-war-maps-/i;
/** Suffix IA adds to LOC scan titles: "(1861, Library of Congress)". */
const IA_LOC_SUFFIX = /\((18\d\d|19\d\d),\s*Library of Congress\)\s*$/i;
const IA_STRONG_CW =
  /\b(u\.s\. civil war|american civil war|civil war|war of the rebellion|confederat|union army|army of the potomac|shenandoah|appomattox|antietam|gettysburg|vicksburg|chickamauga|chancellorsville|fredericksburg|petersburg|bull run|manassas|shiloh|franklin|nashville|fort fisher|mobile bay|seat of war|186[1-5])/i;
const IA_OTHER_WARS =
  /\b(spanish civil|english civil|finnish|finland|syria|syrian|lebanese|lebanon|nepal|congo|ivorian|côte d'ivoire|salvador|salvadoran|algeria|rwanda|rwandan|tajikistan|colombian|cambodia|cambodian|laos|laotian|yemen|yemeni|libya|libyan|irish|ireland|chilean|chile|russian|soviet|chinese|korean|vietnamese|danubian|crimea|crimean|ottoman|turkish|greek civil|chinese civil)/i;

function iaTitle(doc) {
  return String(doc.title || doc.identifier || 'Untitled Civil War map item')
    .replace(IA_LOC_SUFFIX, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function iaHaystack(doc) {
  return [
    iaTitle(doc),
    ...(Array.isArray(doc.subject) ? doc.subject : doc.subject ? [doc.subject] : []),
    Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '',
    ...(Array.isArray(doc.collection) ? doc.collection : doc.collection ? [doc.collection] : []),
  ]
    .join(' ')
    .replace(/\s{2,}/g, ' ');
}

function iaRecord(doc, ingest) {
  const title = iaTitle(doc);
  if (IA_TEXT_PAGE_TITLE.test(title)) return null; // atlas text pages, index pages, covers

  // IA mirrors LOC scans under "loc-civil-war-maps-<LOC id>-..." identifiers:
  // skip the ones whose LOC item is already in this ingest.
  const identifier = String(doc.identifier || '');
  if (IA_LOC_MIRROR_PREFIX.test(identifier)) {
    const embedded = identifier.replace(/^loc-civil-war-maps-/, '').split('-')[0];
    if (ingest && ingest.hasId(embedded)) return null;
  }

  const haystack = iaHaystack(doc);
  if (!IA_STRONG_CW.test(haystack)) return null;
  if (IA_OTHER_WARS.test(haystack) && !IA_STRONG_CW.test(String(doc.subject || '') + ' ' + title)) return null;

  const years = collectYears(
    title,
    Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '',
    doc.date || '',
  );
  const date = pickDate([...(doc.year ? [Number(doc.year)] : []), ...years]);
  const extra = truncateText(
    String(Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '')
      .replace(/Zoomable full resolution image available at davidrumsey\.com\s*\.?\s*/i, '')
      .replace(/\s{2,}/g, ' ')
      .trim(),
    260,
  );
  const location = inferLocation(haystack);
  const campaign = theaterOrCampaign(title, haystack, location);

  return {
    id: `ia-${doc.identifier}`,
    title,
    date,
    location,
    theater_or_campaign: campaign,
    description: buildDescription({ title, date, location, campaign, source: 'ia', extra }),
    thumbUrl: `https://archive.org/services/img/${doc.identifier}`,
    fullImageUrl: '', // resolved from item metadata below
    locSourceUrl: `https://archive.org/details/${doc.identifier}`,
    source: 'ia',
  };
}

async function iaSearchPage(page) {
  const search = new URLSearchParams();
  search.set('q', IA_QUERY);
  for (const field of ['identifier', 'title', 'description', 'year', 'date', 'subject', 'collection']) {
    search.append('fl[]', field);
  }
  search.set('rows', String(IA_ROWS));
  search.set('page', String(page));
  search.set('output', 'json');
  const payload = await fetchJson(`${IA_SEARCH}?${search}`, { maxAttempts: 4 });
  return { numFound: Number(payload?.response?.numFound || 0), docs: payload?.response?.docs || [] };
}

/** Pick the best real image file from an item's file list. */
function iaPickFile(files, { requireRaster } = {}) {
  const candidates = files.filter((file) => {
    const format = String(file.format || '').toLowerCase();
    if (!['jpeg', 'png', 'gif', 'tiff'].includes(format)) return false;
    if (/thumb|tile|icon|\.sq\.|meta|torrent/i.test(String(file.name || ''))) return false;
    if (requireRaster && format !== 'jpeg' && format !== 'png') return false;
    return true;
  });
  candidates.sort((a, b) => Number(b.size || 0) - Number(a.size || 0));
  return candidates[0] || null;
}

async function resolveIaImage(record) {
  const identifier = record.id.slice(3);
  try {
    const payload = await fetchJson(`https://archive.org/metadata/${identifier}`, { maxAttempts: 3 });
    const files = payload?.files || [];
    const best = iaPickFile(files);
    if (!best) return null; // no visual image: generic cover / data-only item
    const url = `https://archive.org/download/${identifier}/${encodeURIComponent(String(best.name))}`;
    return { ...record, fullImageUrl: url };
  } catch (err) {
    // metadata unreachable: keep the item via the standard image service
    return { ...record, fullImageUrl: record.thumbUrl };
  }
}

async function fetchIa(ingest) {
  console.log(`\nInternet Archive: "${IA_QUERY}"`);
  let numFound = Infinity;
  let page = 1;
  let candidates = 0;
  const queue = [];

  while (!ingest.isFull() && (page - 1) * IA_ROWS < numFound && page <= 40) {
    let result;
    try {
      result = await iaSearchPage(page);
    } catch (err) {
      console.warn(`  ! IA search page ${page} failed: ${err.message}`);
      break;
    }
    numFound = result.numFound;
    let kept = 0;
    for (const doc of result.docs) {
      const record = iaRecord(doc, ingest);
      if (!record) {
        ingest.stats.ia.filtered += 1;
        continue;
      }
      candidates += 1;
      kept += 1;
      queue.push(record);
    }
    console.log(
      `  [ia] search page ${page}: ${result.docs.length} docs, ${kept} map candidates, running total ${ingest.records.length + 0}`,
    );
    if (result.docs.length < IA_ROWS) break;
    page += 1;
    await sleep(IA_DELAY_MS * 10);
  }

  // Resolve real image URLs with a small concurrency pool.
  console.log(`  [ia] resolving image files for ${candidates} items...`);
  const resolved = [];
  let cursor = 0;
  let noImage = 0;
  async function worker() {
    while (cursor < queue.length) {
      const record = queue[cursor++];
      const done = await resolveIaImage(record);
      if (!done) {
        noImage += 1;
        continue;
      }
      resolved.push(done);
      if (cursor % 100 === 0) {
        console.log(`  [ia] metadata ${cursor}/${queue.length}`);
      }
      await sleep(IA_DELAY_MS);
    }
  }
  await Promise.all(Array.from({ length: IA_CONCURRENCY }, worker));

  for (const record of resolved) {
    if (ingest.isFull()) break;
    ingest.add(record, 'ia');
  }
  return { candidates, noImage };
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  console.log('Civil War Military Maps Archive - multi-source ingest');
  console.log(`Hard cap: ${MAX_MAPS} maps (Cloudflare Pages free limit: 20,000 files)\n`);

  const ingest = createIngest(MAX_MAPS);

  console.log(`Library of Congress (${locMode}${locMode === 'proxy' ? ` via ${LOC_PROXY}` : ''}):`);
  const locPasses = await fetchLoc(ingest);

  const commonsInfo = await fetchCommons(ingest);

  const iaInfo = await fetchIa(ingest);

  const maps = ingest.records;
  if (!maps.length) throw new Error('No maps collected from any source.');

  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(MAPS_FILE, `${JSON.stringify(maps, null, 2)}\n`, 'utf8');
  await writeFile(USED_IDS_FILE, `${JSON.stringify(maps.map((map) => map.id), null, 2)}\n`, 'utf8');

  const bySource = (source) => maps.filter((map) => map.source === source).length;
  const jsonBytes = Buffer.byteLength(JSON.stringify(maps));
  const mb = (jsonBytes / 1024 / 1024).toFixed(2);
  const estimatedPages = maps.length + 4;

  console.log('\n========================================');
  console.log('Ingest complete');
  console.log('----------------------------------------');
  for (const pass of locPasses) console.log(`  LOC ${pass.pass}: +${pass.added}`);
  console.log(`  Wikimedia Commons categories visited: ${commonsInfo.categories}`);
  console.log(`  Internet Archive candidates resolved: ${iaInfo.candidates} (no image: ${iaInfo.noImage})`);
  console.log('----------------------------------------');
  console.log(`Library of Congress : ${bySource('loc').toLocaleString('en-US')} maps included`);
  console.log(`Wikimedia Commons   : ${bySource('commons').toLocaleString('en-US')} maps included`);
  console.log(`Internet Archive    : ${bySource('ia').toLocaleString('en-US')} maps included`);
  console.log('----------------------------------------');
  console.log(`TOTAL MAPS          : ${maps.length.toLocaleString('en-US')}`);
  console.log(`used-ids.json      : ${maps.length} IDs`);
  console.log(`maps.json size     : ${mb} MB`);
  console.log(
    `Cloudflare budget   : ~${estimatedPages.toLocaleString('en-US')} files of 20,000 | largest file ${mb} MB of 25 MB`,
  );
  console.log(
    maps.length <= 15000 && jsonBytes < 25 * 1024 * 1024
      ? 'Status              : OK - inside the free Cloudflare Pages limits.'
      : 'Status              : WARNING - over budget, lower MAX_MAPS.',
  );
  console.log('========================================');
}

main().catch((err) => {
  console.error(`\nIngest failed: ${err.message}`);
  process.exitCode = 1;
});
