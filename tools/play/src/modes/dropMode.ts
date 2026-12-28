import * as THREE from 'three';
import type { Vec3 } from '@splat-tools/contracts';
import { isOutdoors } from '@splat-tools/io';
import { finite, point3, type Look } from '@splat-tools/ui';
import { createCancelledController, type PlayModeController, type PlayModeHost } from '../runtime/modeTypes';
import { OUTDOORS, outdoorBackdrop, type BackdropScene } from '../splat/backdrop';
import { computeSplatBounds } from '../splat/loaders';
import { isTurned } from '../splat/openSplat';
import { thinScene } from '../splat/thin';
import { DEFAULT_ATELIER_LAYOUT, type GaussianSplatScene } from '../splat/types';
import { WebGPUSplatMesh } from '../splat/WebGPUSplatMesh';
import { homeLook, shellOf, showOpen, skyColor, type Shown } from '../splat/work';
import { NedoDynamicStage } from '../stage/NedoDynamicStage';

export const FABRICS = ['silk', 'linen', 'paper'] as const;

/**
 * Fabric is made in meters, a splat in any size at all. So the splat is brought to where a sheet of
 * silk looks the same on every one of them: this far from the camera, with the spot it looks at in the middle.
 */
const AWAY = 4.2;

/** From the splat's own size to the size fabric is made for. */
interface Place {
  readonly scale: number;
  readonly shift: Vec3;
}

/** Views of the two examples that were made in meters to begin with. */
const MADE_TO_SIZE: Readonly<Record<string, Look>> = {
  sr22: { eye: [3.45, 1.72, 2.65], target: [-0.12, 0.56, 0.38] },
  atelier: { eye: [-0.65, 1.72, 3.15], target: [0.15, 0.92, -0.05] }
};

function placeFor(shown: Shown, madeToSize: boolean): Place {
  if (madeToSize) return { scale: 1, shift: [0, 0, 0] };
  const { eye, target } = homeLook(shown);
  const scale = AWAY / Math.hypot(...eye.map((v, k) => v - target[k]));
  const { floor } = shown.shape;
  return { scale, shift: [-target[0] * scale, floor === null ? 0.6 - target[1] * scale : -floor * scale, -target[2] * scale] };
}

const into = ({ scale, shift }: Place, p: readonly number[]): Vec3 => [p[0] * scale + shift[0], p[1] * scale + shift[1], p[2] * scale + shift[2]];
const back = ({ scale, shift }: Place, p: readonly number[]): Vec3 => [(p[0] - shift[0]) / scale, (p[1] - shift[1]) / scale, (p[2] - shift[2]) / scale];
const allInto = ({ scale, shift }: Place, points: Float32Array): Float32Array => points.map((v, i) => v * scale + shift[i % 3]);

function placeCloud(cloud: GaussianSplatScene, place: Place): GaussianSplatScene {
  if (place.scale === 1) return cloud;
  const positions = allInto(place, cloud.positions);
  return { ...cloud, positions, scales: cloud.scales.map((s) => s * place.scale), bounds: computeSplatBounds(positions) };
}

/** Drops silk, linen and paper on the open splat, which is as solid as its shell and shapes make it. */
export async function createDropMode(host: PlayModeHost): Promise<PlayModeController> {
  const { runtime, splat } = host;
  const { scene, camera, orbit, renderer, canvas } = runtime;
  const plain = runtime.backendKind === 'webgl2';
  const mobile = runtime.gpuProfile === 'mobile';

  host.say(`Loading ${splat.name}…`);
  const shown = await showOpen(splat);
  if (host.isCancelled()) return createCancelledController('drop');
  const { settings, entries } = shown.solids.current;
  const madeToSize = splat.id in MADE_TO_SIZE && !isTurned(splat);
  const place = placeFor(shown, madeToSize);
  const outdoors = isOutdoors(shown.shape);
  const cloud = thinScene(placeCloud(shown.cloud, place), plain ? 36_000 : mobile ? 60_000 : Infinity);

  const stage = await NedoDynamicStage.create(renderer, DEFAULT_ATELIER_LAYOUT, {
    safariShimActive: runtime.safariShimActive,
    weightsAsset: runtime.weightsAsset,
    gpuProfile: runtime.gpuProfile
  });
  if (host.isCancelled()) {
    stage.dispose();
    return createCancelledController('drop');
  }

  const splats = new WebGPUSplatMesh(cloud, {
    depthBias: 0.00018,
    renderOrder: 20,
    maxRadiusPx: plain ? 150 : mobile ? 180 : 420
  });
  splats.onSort = (ms, bytes, thread) => {
    runtime.perf.add(thread === 'worker' ? 'sortWorker' : 'sort', ms);
    runtime.perf.count('sorts');
    runtime.perf.count('sortUploadBytes', bytes);
  };
  const before = { background: scene.background, exposure: renderer.toneMappingExposure };
  if (outdoors) {
    (scene as BackdropScene).backgroundNode = outdoorBackdrop(skyColor(shown.cloud) ?? OUTDOORS.sky);
    renderer.toneMappingExposure *= OUTDOORS.exposure;
  }
  scene.add(splats.mesh, stage.dynamicsGroup, stage.proxies.group);

  const home = madeToSize ? MADE_TO_SIZE[splat.id] : { eye: into(place, homeLook(shown).eye), target: into(place, homeLook(shown).target) };
  const from = host.look ? { eye: into(place, host.look.eye), target: into(place, host.look.target) } : home;
  const long = shown.shape.long * place.scale;
  runtime.configureCamera(from.eye, from.target, {
    fov: 45,
    near: 0.05,
    far: Math.max(60, long * 4),
    minDistance: 0.4,
    maxDistance: Math.max(14, long * 1.5),
    // There is nothing to see under a floor.
    maxPolarAngle: outdoors ? Math.PI : Math.PI * 0.495,
    dampingFactor: 0.06
  });

  // Let the splat appear before the slow part.
  splats.update(camera, runtime.viewportWidth, runtime.viewportHeight, true);
  renderer.render(scene, camera);
  await new Promise((done) => setTimeout(done, 30));

  let wind = 0.35;
  let disposed = false;
  /** The shell, to drop things from above it. */
  let solid: { readonly positions: Float32Array; readonly indices: Uint32Array };

  function makeSolid(): void {
    const { hull } = shellOf(shown, settings);
    solid = { positions: allInto(place, hull.positions), indices: hull.indices };
    const { proxies } = stage;
    proxies.clearAll();
    proxies.addProxy({
      id: 'floor',
      label: 'Floor',
      kind: 'plane',
      position: into(place, [0, shown.shape.floor ?? shown.shape.min[1], 0]),
      rotationY: 0,
      dimensions: [14, 0, 14],
      friction: 0.8,
      locked: true,
      occludesFloorShadow: false
    });
    if (hull.triangleCount)
      proxies.addProxy({
        // Without WebGPU a shell is too much work, and this one has a stand-in.
        id: splat.id === 'sr22' && madeToSize ? 'sr22-hull' : 'shell',
        label: 'Shell',
        kind: 'trimesh',
        position: [0, 0, 0],
        rotationY: 0,
        dimensions: [1, 1, 1],
        friction: 0.58,
        customTrimesh: solid
      });
    for (const e of entries)
      proxies.addProxy({
        ...e,
        position: into(place, e.position),
        rotationY: e.rotationY ?? 0,
        rotation: e.rotation && [...e.rotation],
        dimensions: e.dimensions.map((d) => d * place.scale) as Vec3,
        friction: e.friction ?? 0.6,
        receivesShadow: false,
        occludesFloorShadow: false,
        tags: e.tags && [...e.tags]
      });
    proxies.setDebugMode('hidden');
  }

  /**
   * A spot in the air over the top of what is in the middle of the view, and under the ceiling if there is one.
   * A little to the back, so that a face stays free.
   */
  function above(back = 0.14): Vec3 {
    const { target } = orbit;
    const near = 0.35;
    const by = (x: number, z: number) => Math.hypot(x - target.x, z - target.z);
    const { positions: p, indices } = solid;
    /** Heights of what faces up, and of what faces down, such as a ceiling. The top of a head is no ceiling. */
    const up = [target.y];
    const down: number[] = [];
    for (let t = 0; t < indices.length; t += 3) {
      const [a, b, c] = [indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3];
      if (by(p[a], p[a + 2]) > near) continue;
      const facing = (p[b + 2] - p[a + 2]) * (p[c] - p[a]) - (p[b] - p[a]) * (p[c + 2] - p[a + 2]);
      (facing > 0 ? up : down).push(p[a + 1]);
    }
    for (const e of entries) {
      const [x, y, z] = into(place, e.position);
      const reach = Math.max(...e.dimensions) * place.scale;
      if (by(x, z) < near + reach) up.push(y + reach);
    }
    // A ceiling is over one's head, with a room's worth of air under it.
    const ceiling = Math.min(...down.filter((y) => y > Math.max(target.y + 1, camera.position.y) && !up.some((u) => u < y && u > y - 0.5)));
    const top = Math.max(...up.filter((y) => y < ceiling));
    // Over the middle of that top, such as a head, or it slides off the side one looks from.
    const middle = [0, 0, 0];
    for (let i = 0; i < p.length; i += 3) {
      if (by(p[i], p[i + 2]) > 2 * near || p[i + 1] > top || p[i + 1] < top - 0.3) continue;
      middle[0] += p[i];
      middle[1] += p[i + 2];
      middle[2]++;
    }
    const [x, z] = middle[2] ? [middle[0] / middle[2], middle[1] / middle[2]] : [target.x, target.z];
    const { x: ex, z: ez } = camera.position;
    // In a room there may be a wall or a curtain at the back.
    const further = (outdoors ? back : Math.min(back, 0)) / Math.max(0.2, Math.hypot(x - ex, z - ez));
    const aside = () => (Math.random() - 0.5) * 0.12;
    return [x + (x - ex) * further + aside(), Math.min(top + 0.4, ceiling - 0.15), z + (z - ez) * further + aside()];
  }

  function drop(kind: (typeof FABRICS)[number], at?: Vec3): void {
    if (kind === 'silk') stage.dropSilkSheet(at ?? above(), 1.3, 1.3);
    else if (kind === 'linen') stage.dropLinenDrape(at ?? above());
    else {
      // Sheets are small, so a few at once, on this side where one sees them.
      const [x, y, z] = at ?? above(-0.2);
      for (const side of [-1, 0, 1]) stage.tossPaperSheet([x + side * 0.38, y + side * 0.06, z], [side * -0.3, 0, 0.1]);
    }
    host.changed();
  }

  /** Nothing falls until someone drops it. Only the room has a curtain of its own. */
  function start(): void {
    if (madeToSize && splat.id === 'atelier') stage.spawnCurtain();
  }

  makeSolid();
  stage.setWindStrength(wind);
  start();

  const raycaster = new THREE.Raycaster();
  const aim = (e: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    raycaster.setFromCamera(
      new THREE.Vector2(((e.clientX - box.left) / box.width) * 2 - 1, 1 - ((e.clientY - box.top) / box.height) * 2),
      camera
    );
    return raycaster;
  };
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || !stage.tryStartGrab(aim(e), camera)) return;
    orbit.enabled = false;
    canvas.setPointerCapture(e.pointerId);
  };
  const onMove = (e: PointerEvent) => {
    if (stage.isGrabbing()) stage.updateGrab(aim(e));
  };
  const onUp = (e: PointerEvent) => {
    if (!stage.isGrabbing()) return;
    stage.releaseGrab();
    orbit.enabled = true;
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
  };
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);

  return {
    modeId: 'drop',
    stepFrame(dt, width, height) {
      if (disposed) return;
      stage.stepFrame(dt);
      splats.update(camera, width, height, false);
    },
    getState: () => ({
      paused: stage.isPaused(),
      wind,
      splatCount: cloud.count,
      scale: place.scale,
      ...stage.getStats()
    }),
    run(command, args) {
      if (command === 'setWind') {
        wind = finite(args.strength, 'wind', 0, 1);
        stage.setWindStrength(wind);
        return host.changed();
      }
      if (command !== 'drop') throw new Error(`Cannot ${command} here`);
      const kind = FABRICS.find((f) => f === args.kind);
      if (!kind) throw new Error('Unknown fabric');
      drop(kind, args.at === undefined ? undefined : into(place, point3(args.at)));
    },
    setPaused(paused) {
      stage.setPaused(paused);
      host.changed();
    },
    reset() {
      stage.clearDynamics();
      stage.setPaused(false);
      start();
      host.changed();
    },
    look: () => ({ eye: back(place, camera.position.toArray()), target: back(place, orbit.target.toArray()) }),
    async readTelemetry() {
      const [bodies, diagnostics] = await Promise.all([stage.world.readTelemetry(), stage.world.readDiagnostics()]);
      return { bodies, diagnostics };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      orbit.enabled = true;
      scene.remove(splats.mesh, stage.dynamicsGroup, stage.proxies.group);
      scene.background = before.background;
      (scene as BackdropScene).backgroundNode = null;
      renderer.toneMappingExposure = before.exposure;
      stage.dispose();
      splats.dispose();
    }
  };
}

