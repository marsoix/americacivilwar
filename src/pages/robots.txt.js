import { SITE_URL } from '../config.js';

export const prerender = true;

/** robots.txt generated at build time so it always follows SITE_URL. */
export function GET() {
  const body = `User-agent: *
Allow: /

Sitemap: ${SITE_URL}/sitemap.xml
`;

  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
