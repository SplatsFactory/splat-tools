import { appendFile, copyFile, readFile, writeFile } from 'node:fs/promises';
import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../..');

/**
 * What the host does when a file isn't there (#26). It answers 404 with the home page, and `_headers` lets browsers keep
 * only the files that are there. A rule for all of /assets/ would let them keep the 404 as well.
 */
const missingFiles: Plugin = {
  name: 'missing-files',
  apply: 'build',
  async writeBundle({ dir }, files) {
    const rules = Object.keys(files).filter((file) => file.startsWith('assets/')).map((file) => `\n/${file}\n  Cache-Control: public, max-age=31536000, immutable\n`);
    await appendFile(`${dir}/_headers`, rules.join(''));
    await copyFile(`${dir}/index.html`, `${dir}/404.html`);
  }
};

/** `VIEW_IN=http://127.0.0.1:4173 npm run build` lets a local gallery show /view as well. The site itself never does. */
const viewLocally: Plugin = {
  name: 'view-locally',
  apply: 'build',
  writeBundle: {
    // After `missingFiles`, which adds to the same file.
    sequential: true,
    async handler({ dir }) {
      const { VIEW_IN } = process.env;
      if (!VIEW_IN) return;
      const headers = await readFile(`${dir}/_headers`, 'utf8');
      await writeFile(`${dir}/_headers`, headers.replace('frame-ancestors https://monroes.space', `$& ${new URL(VIEW_IN).origin}`));
    }
  }
};

export default defineConfig({
  root: __dirname,
  plugins: [missingFiles, viewLocally],
  resolve: {
    alias: {
      '@splat-tools/contracts': resolve(root, 'packages/contracts/src/index.ts'),
      '@splat-tools/io': resolve(root, 'packages/io/src/index.ts'),
      '@splat-tools/ui': resolve(root, 'packages/ui/src/index.ts'),
      '@splat-tools/merge': resolve(root, 'tools/merge/src/index.ts'),
      '@splat-tools/flight': resolve(root, 'tools/flight/src/index.ts'),
      '@splat-tools/play': resolve(root, 'tools/play/src/index.ts')
    }
  },
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: { index: resolve(__dirname, 'index.html'), view: resolve(__dirname, 'view.html') },
      output: {
        manualChunks(id) {
          // Part of the hub shell, and of the view for the gallery.
          if (id.includes('vite/preload-helper') || id.includes('/apps/hub/src/again')) return 'preload';
          // Reading a splat takes no 3D engine, so Save and the splat menu load without one.
          if (/\/tools\/play\/src\/splat\/(loaders|packed|demoScenes|proceduralStage|types|openSplat|work|thin)\./.test(id)) return 'splat-data';
          // Drawing one takes no physics, which is 4 MB. What both use goes with the drawing.
          if (/\/tools\/play\/src\/(splat\/|runtime\/(antialias|framePerf|perfCommands|gpuSplatPipeline|bitonicSortWgsl|splatGatherWgsl)\.)/.test(id)) return 'splat-gpu';
          if (id.includes('/tools/play/src/stage/manualPanes')) return 'pane-geometry';
          if (id.includes('/tools/play/src/modes/cloth/')) return 'mode-cloth';
          if (id.includes('/tools/play/src/modes/tet/')) return 'mode-tet';
          if (id.includes('/tools/play/src/modes/water/')) return 'mode-water';
          if (id.includes('/tools/play/src/modes/dropMode') ||
              /\/tools\/play\/src\/stage\/(NedoDynamicStage|ProxyColliderSystem)/.test(id)) return 'mode-drop';
          if (id.includes('/tools/play/')) return 'tool-play';
          if (id.includes('/node_modules/nedo-web-sim/')) return 'vendor-nedo';
          if (id.includes('/node_modules/three/')) return 'vendor-three';
          const tool = /\/tools\/(merge|sky|collision|water|flight)\//.exec(id);
          if (tool) return `tool-${tool[1]}`;
          if (id.includes('/packages/ui/')) return 'ui-chrome';
          if (/\/apps\/hub\/src\/(popover|files|menus)/.test(id)) return 'hub-menus';
          if (id.includes('/packages/io/')) return 'pkg-io';
          if (id.includes('/packages/contracts/')) return 'pkg-contracts';
          return undefined;
        }
      }
    }
  }
});
