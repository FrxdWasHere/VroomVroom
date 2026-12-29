import { defineConfig } from 'vite';

// Relative base so the production build also works when served from a
// subpath (e.g. GitHub Pages project sites), not only from domain root.
export default defineConfig({
  base: './',
});
