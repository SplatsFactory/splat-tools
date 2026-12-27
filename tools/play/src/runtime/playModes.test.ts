/// <reference types="vite/client" />
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import pageSource from '../page.ts?raw';
import clothSource from '../cloth.ts?raw';
import squishSource from '../squish.ts?raw';
import bindSplatsWgslRaw from '../modes/cloth/bindSplats.wgsl?raw';
import { CLOTH_PROJECT_WGSL } from '../modes/cloth/clothProjectWgsl';
import { TET_SPLAT_DEFORM_WGSL } from '../modes/tet/tetDeformWgsl';
import { BITONIC_SORT_WGSL } from './bitonicSortWgsl';
import { SPLAT_GATHER_WGSL } from './splatGatherWgsl';
import {
  buildWebGPUPerspectiveMatrix,
  checkWebGPUComputeLimits,
  detectPlayGpuProfile,
  selectWebGPUFeatures
} from './playRuntime';
import { PlayModeManager } from './modeManager';
import { createCancelledController, type PlayModeController, type PlayModeHost, type PlayModeId } from './modeTypes';

function stubMode(modeId: PlayModeId, events: string[]): PlayModeController {
  return { ...createCancelledController(modeId), dispose: () => void events.push(`dispose:${modeId}`) };
}
const createHost = (isCancelled: () => boolean) => ({ isCancelled }) as PlayModeHost;

/** A loader that waits until it is told to finish. */
function slowLoader() {
  let finish!: (mode: PlayModeController) => void;
  const made = new Promise<PlayModeController>((resolve) => (finish = resolve));
  const loader = { host: null as PlayModeHost | null, finish, load: async (host: PlayModeHost) => ((loader.host = host), made) };
  return loader;
}
const settled = () => new Promise((done) => setTimeout(done));

describe('one mode at a time', () => {
  it('loads a mode when it is asked for, and disposes the one before first', async () => {
    const events: string[] = [];
    const load = (id: PlayModeId) => vi.fn(async () => (events.push(`load:${id}`), stubMode(id, events)));
    const loaders = { drop: load('drop'), hang: load('hang') };
    const modes = new PlayModeManager({ loaders, createHost });
    expect(loaders.drop).not.toHaveBeenCalled();
    expect((await modes.switchTo('drop'))?.modeId).toBe('drop');
    expect(loaders.hang).not.toHaveBeenCalled();
    await modes.switchTo('hang');
    // The mode that is open already is not loaded again.
    await modes.switchTo('hang');
    expect(modes.active?.modeId).toBe('hang');
    modes.dispose();
    expect(modes.active).toBeNull();
    expect(events).toEqual(['load:drop', 'dispose:drop', 'load:hang', 'dispose:hang']);
    expect(await modes.switchTo('drop')).toBeNull();
  });

  it('loads once when it is asked twice', async () => {
    const drop = vi.fn(async () => stubMode('drop', []));
    const modes = new PlayModeManager({ loaders: { drop }, createHost });
    const [a, b] = await Promise.all([modes.switchTo('drop'), modes.switchTo('drop')]);
    expect(a).toBe(b);
    expect(drop).toHaveBeenCalledTimes(1);
  });

  it('drops a slow mode that was overtaken', async () => {
    const events: string[] = [];
    const slow = slowLoader();
    const modes = new PlayModeManager({ loaders: { hang: slow.load, drop: async () => stubMode('drop', events) }, createHost });
    const hang = modes.switchTo('hang');
    await settled();
    expect(slow.host?.isCancelled()).toBe(false);
    await modes.switchTo('drop');
    expect(slow.host?.isCancelled()).toBe(true);
    slow.finish(stubMode('hang', events));
    expect(await hang).toBeNull();
    expect(events).toEqual(['dispose:hang']);
    expect(modes.active?.modeId).toBe('drop');
  });

  it('drops a mode that loads after the page was left', async () => {
    const events: string[] = [];
    const slow = slowLoader();
    const modes = new PlayModeManager({ loaders: { squish: slow.load }, createHost });
    const squish = modes.switchTo('squish');
    await settled();
    modes.dispose();
    expect(slow.host?.isCancelled()).toBe(true);
    slow.finish(stubMode('squish', events));
    expect(await squish).toBeNull();
    expect(events).toEqual(['dispose:squish']);
  });

  it('says so when a page has no such mode, and still opens another', async () => {
    const modes = new PlayModeManager({ loaders: { drop: async () => stubMode('drop', []) }, createHost });
    await expect(modes.switchTo('squish')).rejects.toThrow('no squish');
    expect((await modes.switchTo('drop'))?.modeId).toBe('drop');
  });
});

describe('@splat-tools/play', () => {
  it('builds a valid WebGPU [0, 1] NDC depth projection matrix', () => {
    const cam = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 20);
    const mat = new Float32Array(16);
    buildWebGPUPerspectiveMatrix(cam, mat, 0);

    // Transform view-space points on near (z = -0.1) and far (z = -20) planes
    const projectZ = (vz: number) => {
      const clipZ = mat[10] * vz + mat[14];
      const clipW = mat[11] * vz + mat[15];
      return clipZ / clipW;
    };
    expect(projectZ(-0.1)).toBeCloseTo(0, 5);
    expect(projectZ(-20)).toBeCloseTo(1, 5);
    expect(projectZ(-1.0)).toBeGreaterThan(0);
    expect(projectZ(-1.0)).toBeLessThan(1);
  });

  it('puts the middle of the picture in the middle of what the panel leaves free', () => {
    const cam = new THREE.PerspectiveCamera(45, 2, 0.1, 20);
    cam.setViewOffset(1000, 500, 170, 0, 1000, 500);
    const mat = new Float32Array(16);
    buildWebGPUPerspectiveMatrix(cam, mat, 0);
    // Straight ahead lands 170 of 1000 pixels left of the middle.
    expect(-mat[8]).toBeCloseTo(-0.34, 5);
  });

  it('loads its modes only when they open, and keeps WGSL free of what Safari lacks', () => {
    for (const source of [pageSource, clothSource, squishSource]) expect(source).not.toMatch(/^import (?!type).*from ['"]\.\/modes\//m);
    expect(clothSource).toContain("import('./modes/dropMode')");
    expect(clothSource).toContain("import('./modes/cloth/clothMode')");
    expect(squishSource).toContain("import('./modes/tet/tetMode')");

    for (const wgsl of [
      bindSplatsWgslRaw,
      CLOTH_PROJECT_WGSL,
      TET_SPLAT_DEFORM_WGSL,
      BITONIC_SORT_WGSL,
      SPLAT_GATHER_WGSL
    ]) {
      expect(wgsl).not.toContain('atomicCompareExchangeWeak');
    }
  });

  it('detects mobile/Android GPU profile and honors ?gpuProfile overrides', () => {
    const androidUa =
      'Mozilla/5.0 (Linux; Android 15; SM-F956U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36';
    const desktopUa =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

    expect(detectPlayGpuProfile(androidUa, '')).toBe('mobile');
    expect(detectPlayGpuProfile(desktopUa, '')).toBe('desktop');
    expect(detectPlayGpuProfile(desktopUa, '?gpuProfile=mobile')).toBe('mobile');
    expect(detectPlayGpuProfile(androidUa, '?gpuProfile=desktop')).toBe('desktop');
  });

  it('validates minimum WebGPU compute limits required by nedo-web-sim', () => {
    expect(
      checkWebGPUComputeLimits({
        maxStorageBuffersPerShaderStage: 8,
        maxComputeWorkgroupStorageSize: 16384,
        maxComputeInvocationsPerWorkgroup: 256,
        maxComputeWorkgroupSizeX: 256
      })
    ).toEqual({ ok: true });

    const compatMode = checkWebGPUComputeLimits({
      maxStorageBuffersPerShaderStage: 4,
      maxComputeWorkgroupStorageSize: 16384,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupSizeX: 256
    });
    expect(compatMode.ok).toBe(false);
    expect(compatMode.reason).toContain('maxStorageBuffersPerShaderStage');
  });

  it('selects conservative WebGPU features on mobile (fp32 default, no experimental features)', () => {
    const allFeatures = new Set([
      'shader-f16',
      'depth32float-stencil8',
      'float32-filterable',
      'depth-clip-control',
      'rg11b10ufloat-renderable',
      'subgroups',
      'dual-source-blending',
      'timestamp-query'
    ]);

    const mobileDefault = selectWebGPUFeatures(allFeatures, 'mobile');
    expect(mobileDefault).not.toContain('shader-f16');
    expect(mobileDefault).not.toContain('subgroups');
    expect(mobileDefault).not.toContain('timestamp-query');
    expect(mobileDefault).toContain('depth32float-stencil8');

    const mobileForcedF16 = selectWebGPUFeatures(allFeatures, 'mobile', 'f16');
    expect(mobileForcedF16).toContain('shader-f16');

    const desktopDefault = selectWebGPUFeatures(allFeatures, 'desktop');
    expect(desktopDefault).toContain('shader-f16');
    expect(desktopDefault).not.toContain('subgroups');

    const desktopForcedFp32 = selectWebGPUFeatures(allFeatures, 'desktop', 'fp32');
    expect(desktopForcedFp32).not.toContain('shader-f16');

    // timestamp-query is requested only for the ?perf=1 timing readout
    expect(desktopDefault).not.toContain('timestamp-query');
    expect(selectWebGPUFeatures(allFeatures, 'desktop', null, true)).toContain('timestamp-query');
    expect(selectWebGPUFeatures(allFeatures, 'mobile', null, true)).toContain('timestamp-query');
    expect(selectWebGPUFeatures(new Set<string>(), 'desktop', null, true)).not.toContain(
      'timestamp-query'
    );
  });
});
