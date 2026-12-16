import maps from '../data/maps.json';
import { SITE_URL } from '../config.js';

export const prerender = true;

/** Static XML sitemap: home + every map record. */
export function GET() {
  const entries = [
    `<url><loc>${SITE_URL}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>`,
    ...maps.map(
      (map) =>
        `<url><loc>${SITE_URL}/map/${map.id}/</loc><changefreq>monthly</changefreq><priority>0.7</priority></url>`,
    ),
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.join('\n')}
</urlset>
`;

  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8' },
  });
}
