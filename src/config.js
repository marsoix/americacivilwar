/**
 * Central site configuration.
 * Override the deployed origin at build time with SITE_URL when needed.
 */
export const SITE_URL = process.env.SITE_URL || 'https://americacivilwar.vintagemaps.online';
export const SITE_NAME = 'Civil War Military Maps Archive';
export const SITE_SHORT_NAME = 'Civil War Military Maps';
export const SITE_TAGLINE = 'A digital archive of American Civil War military maps, 1861-1865';
export const SITE_DESCRIPTION =
  'Browse a curated archive of Civil War military maps digitized by the Library of Congress. Search battle maps, campaign atlases, and reconnaissance charts by year, theater, and state.';
export const SITE_AUTHOR = 'Vintage Maps Network';
