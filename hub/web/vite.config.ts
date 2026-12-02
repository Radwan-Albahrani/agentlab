import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import stylex from '@stylexjs/unplugin';
import type { PluginOption } from 'vite';

// Vitest needs the Rollup variant: the Vite one starts a CSS timer that keeps Vitest from exiting.
const stylexPlugin = (process.env.VITEST ? stylex.rollup() : stylex.vite()) as PluginOption;
const TARGETS = ['chrome123', 'edge123', 'firefox120', 'safari17.5', 'ios17.5'];

// The liquid-glass-ui kit inserts Glisse's stylesheet when its glisse module loads, but its package.json (v0.2.0)
// calls only CSS files side effects, so a production build drops that insert. Goes once the kit lists the module.
const keepGlisseStyles: PluginOption = {
  name: 'keep-glisse-styles',
  transform(code, id) {
    if (/liquid-glass-ui-sdk[\\/]src[\\/]glisse[\\/]index\.ts$/.test(id)) return { code, moduleSideEffects: true };
  },
};

export default defineConfig({
  plugins: [stylexPlugin, react(), keepGlisseStyles],
  // Vite's default target rewrites light-dark() into a fallback that ignores the theme toggle.
  build: { outDir: 'dist', sourcemap: false, target: TARGETS, cssTarget: TARGETS },
  server: { proxy: { '/api': process.env.HUB_URL ?? 'http://127.0.0.1:7189' } },
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    // agent-bridge steps take ~1s idle and pass the 5s default when agents load the machine
    testTimeout: 20_000,
  },
});
