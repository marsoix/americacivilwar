import { defineConfig } from 'astro/config';
import { SITE_URL } from './src/config.js';

export default defineConfig({
  site: process.env.SITE_URL || SITE_URL,
  output: 'static',
  trailingSlash: 'always',
  build: {
    format: 'directory',
  },
});
