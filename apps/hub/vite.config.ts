import { defineConfig } from 'vite';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../..');

export default defineConfig({
  root: __dirname,
  resolve: {
    alias: {
      '@splat-tools/contracts': resolve(root, 'packages/contracts/src/index.ts'),
      '@splat-tools/io': resolve(root, 'packages/io/src/index.ts'),
      '@splat-tools/viewer': resolve(root, 'packages/viewer/src/index.ts'),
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
      output: {
        manualChunks(id) {
          if (id.includes('vite/preload-helper')) return 'preload';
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
          if (id.includes('/node_modules/playcanvas/')) return 'vendor-playcanvas';
          const tool = /\/tools\/(merge|sky|collision|water|flight)\//.exec(id);
          if (tool) return `tool-${tool[1]}`;
          if (id.includes('/packages/ui/')) return 'ui-chrome';
          if (/\/apps\/hub\/src\/(popover|files|menus)/.test(id)) return 'hub-menus';
          if (id.includes('/packages/viewer/')) return 'pkg-viewer';
          if (id.includes('/packages/io/')) return 'pkg-io';
          if (id.includes('/packages/contracts/')) return 'pkg-contracts';
          return undefined;
        }
      }
    }
  }
});
