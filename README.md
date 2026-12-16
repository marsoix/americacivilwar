# Civil War Military Maps Archive

A static, editorial archive of American Civil War military maps (1861-1865)
drawn from open digitizations by the Library of Congress, Wikimedia Commons,
and the Internet Archive. Built with Astro and deployed on Cloudflare Pages at
`https://americacivilwar.vintagemaps.online`.

## Stack

- [Astro](https://astro.build/) static site generation (no client framework)
- Plain CSS with a paper-and-ink archival design system
- Vanilla client-side search and filters
- Node scripts for the multi-source map ingest and Pinterest CSV export

## Commands

```bash
npm install
npm run ingest       # fetch maps (LOC + Commons + IA) -> src/data/maps.json + used-ids.json
npm run dev          # local dev server
npm run build        # static build -> dist/
npm run preview      # preview the production build
npm run pinterest    # export Pinterest CSVs -> pinterest-exports/
```

## Data ingest

`scripts/fetch-maps.js` combines three open sources into one schema and writes
`src/data/maps.json` plus `used-ids.json` at the project root.

### Sources

| Source | How it is queried |
| --- | --- |
| **Library of Congress** | The *Civil War Maps* digital collection (`/collections/civil-war-maps/?fo=json`) plus Civil War map searches on the maps portal (`q=civil war military map`, `q=civil war map`, `q=war of the rebellion map`), paginated with `fo=json&c=50&sp=N`. |
| **Wikimedia Commons** | `commons.wikimedia.org/w/api.php`, walking Civil War map categories recursively through up to 3 levels of subcategories, using `generator=categorymembers` with `prop=imageinfo` (`iiprop=url\|size\|mime\|extmetadata`, `iiurlwidth=800`) for direct 800px thumbs and original files. |
| **Internet Archive** | `archive.org/advancedsearch.php` with `mediatype:image AND title:(map*) AND (civil war OR "war of the rebellion" OR subject:("U.S. Civil War"))` in batches of 500, plus a per-item `metadata` lookup so `fullImageUrl` is a real image file (this also drops cover/text-page items). |

Requested-but-missing Commons categories (`Battle maps of…`, `Military maps of…`,
`Civil War maps in the Library of Congress`) do not exist; the script logs this
and crawls the real equivalents (`Maps of battles of the American Civil War`,
`Old maps of the American Civil War`, and the Henrico County category).

### Record schema

| Field | Meaning |
| --- | --- |
| `id` | Dataset ID: LOC item ID, `commons-<pageid>`, or `ia-<identifier>` (also the `/map/[id]` route) |
| `title` | Cleaned English title |
| `date` | Normalised date, preferring the Civil War years |
| `location` | Cleaned place heading or inferred US states |
| `theater_or_campaign` | Campaign or theater inferred from the record |
| `description` | SEO-oriented English research description |
| `thumbUrl` | Direct repository image (grid thumbnail) |
| `fullImageUrl` | Direct repository image (full resolution) |
| `locSourceUrl` | Canonical source record (LOC / Commons / Archive item) |
| `source` | `loc`, `commons`, or `ia` |

`used-ids.json` in the project root lists every included dataset ID so future
satellite sites for other periods can exclude them and avoid duplicate content.

### Dedup and filters

- No duplicates by ID or by image URL, ever.
- The same map digitized by two repositories is kept once: titles are
  normalized (lowercase, punctuation and years stripped, Commons `LOC <id>`
  marks removed) and a record whose title matches another source's title is
  skipped. First source wins (LOC > Commons > Internet Archive).
- Only visual maps: PDFs/DjVu/audio/video are dropped, tiny images (< 400px)
  and obvious non-map files (logos, icons, coats of arms) are dropped, and
  Internet Archive atlas text pages, index pages, and covers are dropped
  together with items that have no real image file.

### Limits

The script prints a per-source summary and a Cloudflare Pages budget check.
`MAX_MAPS` (default 15000) is a hard cap so the build always stays under the
free plan's 20,000-file limit; optional knobs include `LOC_PROXY_PREFIX`,
`LOC_PAGE_DELAY_MS`, `COMMONS_MAX_DEPTH`, `COMMONS_MAX_CATEGORIES`, `IA_QUERY`,
`IA_CONCURRENCY`.

### Networks where loc.gov blocks the request

The Library of Congress sits behind bot protection on some networks. The script
tries the direct API first and falls back to `LOC_PROXY_PREFIX`
(default `https://r.jina.ai/`) automatically. Set the variable to force the
proxy from the start:

```powershell
$env:LOC_PROXY_PREFIX="https://r.jina.ai/"
npm run ingest
```

## Pinterest export

`scripts/export-pinterest.js` writes `pinterest-exports/*.csv` with at most 200
rows per file and the columns `Title, Media URL, Pinterest board, Description,
Link`. The board is `Civil War Military Maps`; links point at the map page using
the configurable `SITE_URL`:

```powershell
$env:SITE_URL="https://americacivilwar.vintagemaps.online"
npm run pinterest
```

The default is already `https://americacivilwar.vintagemaps.online`; set
`SITE_URL` only to export for another origin (for example a preview alias).

## Deployment (Cloudflare Pages)

1. Push the project to a Git repository.
2. In Cloudflare Pages create a project and connect the repository.
3. Use these build settings:
   - Framework preset: **Astro**
   - Build command: `npm run build`
   - Build output directory: `dist`
   - Node version: 22.23.4 or newer (`NODE_VERSION=22.23.4`)
4. Deploy. The production URL is `https://americacivilwar.vintagemaps.online`
   (the `*.pages.dev` address stays available as a preview alias).
5. In Cloudflare Pages, add `americacivilwar.vintagemaps.online` under
   **Custom domains** and create the matching DNS record in the
   `vintagemaps.online` zone. Set `SITE_URL` in the build environment so
   canonical URLs, Open Graph tags, the sitemap, robots.txt, and Pinterest links
   all follow the production origin.

No server, database, or paid add-on is required: the site is fully static.

## Project structure

```
scripts/
  fetch-maps.js          multi-source ingest (LOC + Commons + Internet Archive)
  export-pinterest.js    Pinterest CSV export
src/
  config.js              SITE_URL and site identity
  data/
    maps.json            generated map records
    network.json         hub + sister sites for header/footer blocks
  components/            MapCard, SiteHeader, SiteFooter, NetworkBlock
  layouts/BaseLayout.astro
  lib/maps.js            shared map helpers (dates, states, image sizing)
  pages/
    index.astro          searchable archive
    map/[id].astro       individual map record
    sitemap.xml.js       generated sitemap
    robots.txt.js        generated robots file
    404.astro
  styles/global.css
public/favicon.svg
used-ids.json            generated list of included dataset IDs
pinterest-exports/       generated Pinterest CSVs
```

## Rights and attribution

The source records and digitized images come from the Library of Congress
Geography and Map Division, Wikimedia Commons, and the Internet Archive
(including the David Rumsey map collection). Images are hot-linked from each
repository; nothing is re-hosted here. Rights statements vary by item: consult
each source record via `locSourceUrl` for final terms.
