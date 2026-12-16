/** Shared helpers for map records. */

export const US_STATES = [
  'Alabama',
  'Alaska',
  'Arizona',
  'Arkansas',
  'California',
  'Colorado',
  'Connecticut',
  'Delaware',
  'District of Columbia',
  'Florida',
  'Georgia',
  'Hawaii',
  'Idaho',
  'Illinois',
  'Indiana',
  'Iowa',
  'Kansas',
  'Kentucky',
  'Louisiana',
  'Maine',
  'Maryland',
  'Massachusetts',
  'Michigan',
  'Minnesota',
  'Mississippi',
  'Missouri',
  'Montana',
  'Nebraska',
  'Nevada',
  'New Hampshire',
  'New Jersey',
  'New Mexico',
  'New York',
  'North Carolina',
  'North Dakota',
  'Ohio',
  'Oklahoma',
  'Oregon',
  'Pennsylvania',
  'Rhode Island',
  'South Carolina',
  'South Dakota',
  'Tennessee',
  'Texas',
  'Utah',
  'Vermont',
  'Virginia',
  'Washington',
  'West Virginia',
  'Wisconsin',
  'Wyoming',
];

/** First four-digit year in the record's date, or "Undated". */
export function mapYear(map) {
  const match = String(map.date || '').match(/\b(1[5-9]\d{2}|20\d{2})\b/);
  return match ? match[1] : 'Undated';
}

/** Repository label for a record source. */
export const SOURCE_LABELS = {
  loc: 'Library of Congress',
  commons: 'Wikimedia Commons',
  ia: 'Internet Archive',
};

export function sourceLabel(map) {
  return SOURCE_LABELS[map.source] || 'Library of Congress';
}

/** Repository home page for a record source. */
export const SOURCE_HOME = {
  loc: 'https://www.loc.gov/maps/',
  commons: 'https://commons.wikimedia.org/',
  ia: 'https://archive.org/',
};

/** US states mentioned in the location string (exact comma-separated tokens first). */
export function mapStates(map) {
  const tokens = String(map.location || '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);

  const exact = US_STATES.filter((state) => tokens.includes(state.toLowerCase()));
  if (exact.length) return exact;

  return US_STATES.filter((state) =>
    tokens.some((token) => new RegExp(`\\b${state.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(token)),
  );
}

/** Return a IIIF derivative bounded to `max` pixels, or the original URL. */
export function sizedImage(url, max = 1600) {
  if (!url || !url.includes('/image-services/iiif/')) return url;
  return url.replace(/\/full\/[^/]+\/0\/default\.jpg$/i, `/full/!${max},${max}/0/default.jpg`);
}

/**
 * Best image for a detail-page hero. LOC keeps IIIF derivatives (bounded);
 * Commons uses its 800px thumb (originals are often multi-megabyte TIFFs);
 * Internet Archive uses the direct scan file when it is browser-renderable.
 */
export function displayImage(map, max = 1800) {
  if (map.source === 'loc') return sizedImage(map.fullImageUrl, max);
  if (map.source === 'ia') {
    return /\.(jpe?g|png)$/i.test(map.fullImageUrl || '') ? map.fullImageUrl : map.thumbUrl;
  }
  return map.thumbUrl;
}

/** Best image for Open Graph / Pinterest pins, bounded to a sane size. */
export function pinImage(map, max = 1200) {
  if (map.source === 'loc') return sizedImage(map.thumbUrl, max);
  if (map.source === 'ia') {
    return /\.(jpe?g|png)$/i.test(map.fullImageUrl || '') ? map.fullImageUrl : map.thumbUrl;
  }
  return map.thumbUrl;
}

/**
 * LOC's IIIF service can be unavailable while its storage service is up.
 * Derive a small fallback image per source (empty string = no fallback).
 */
export function fallbackImage(map) {
  if (map.source === 'loc') {
    if (!map.thumbUrl || !map.thumbUrl.includes('/image-services/iiif/')) return '';
    const identifier = map.thumbUrl.split('/image-services/iiif/')[1]?.split('/full/')[0];
    return identifier ? `https://tile.loc.gov/storage-services/${identifier.replace(/:/g, '/')}.gif` : '';
  }
  if (map.source === 'ia') {
    return /\.(tiff?|gif)$/i.test(map.fullImageUrl || '') ? map.thumbUrl : '';
  }
  if (map.source === 'commons') {
    return /\.(jpe?g|png|gif|svg|webp)$/i.test(map.fullImageUrl || '') ? map.fullImageUrl : '';
  }
  return '';
}

/** Related maps: same campaign first, then shared states, then same year. */
let relatedIndex = null;

function buildRelatedIndex(all) {
  const byCampaign = new Map();
  const byState = new Map();
  const byYear = new Map();
  const byLocation = new Map();
  const add = (target, key, map) => {
    const normalized = String(key || '').toLowerCase();
    if (!normalized) return;
    let list = target.get(normalized);
    if (!list) target.set(normalized, (list = []));
    list.push(map);
  };
  for (const map of all) {
    add(byCampaign, map.theater_or_campaign, map);
    for (const state of mapStates(map)) add(byState, state, map);
    const year = mapYear(map);
    if (year !== 'Undated') add(byYear, year, map);
    add(byLocation, map.location, map);
  }
  return { byCampaign, byState, byYear, byLocation };
}

export function relatedMaps(map, all, limit = 8) {
  if (!relatedIndex || relatedIndex.all !== all) {
    relatedIndex = { all, data: buildRelatedIndex(all) };
  }
  const { byCampaign, byState, byYear, byLocation } = relatedIndex.data;

  const pool = new Set();
  const collect = (target, key) => {
    for (const candidate of target.get(String(key || '').toLowerCase()) || []) pool.add(candidate);
  };
  collect(byCampaign, map.theater_or_campaign);
  for (const state of mapStates(map)) collect(byState, state);
  const year = mapYear(map);
  if (year !== 'Undated') collect(byYear, year);
  collect(byLocation, map.location);

  const stateSet = new Set(mapStates(map));
  return [...pool]
    .filter((candidate) => candidate.id !== map.id)
    .map((candidate) => {
      let score = 0;
      if (candidate.theater_or_campaign === map.theater_or_campaign) score += 6;
      score += mapStates(candidate).filter((state) => stateSet.has(state)).length * 3;
      if (year !== 'Undated' && mapYear(candidate) === year) score += 2;
      if (candidate.location === map.location) score += 1;
      return { candidate, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.candidate.title.localeCompare(b.candidate.title))
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

/** 1 -> "0001" */
export function folio(number) {
  return String(number).padStart(4, '0');
}

export function formatNumber(value) {
  return Number(value).toLocaleString('en-US');
}

export function truncate(text, max = 160) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(' '))}…`;
}
