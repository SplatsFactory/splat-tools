import * as THREE from 'three';
import { MeshBasicNodeMaterial, type Node, type StorageInstancedBufferAttribute, type WebGPURenderer } from 'three/webgpu';
import {
  Discard,
  Fn,
  If,
  abs,
  atan,
  cameraProjectionMatrix,
  cameraViewMatrix,
  cameraPosition,
  cross,
  dot,
  float,
  floor,
  instanceIndex,
  max,
  mix,
  mod,
  normalView,
  normalize,
  positionLocal,
  select,
  sin,
  smoothstep,
  storage,
  time,
  uv,
  varying,
  vec3,
  vec4
} from 'three/tsl';
import type { BackdropScene } from '../../splat/backdrop';
import { WebGPUSplatMesh, type WebGPUSplatOptions } from '../../splat/WebGPUSplatMesh';
import type { GaussianSplatScene } from '../../splat/types';
import { Basin, type PoolBasin } from './Basin';
import { MAX_BALLS } from './waterWgsl';
import type { MovingWater } from './movingWater';
import type { WaterSim } from './WaterSim';
import { WATER_PASS, WaterShading, createSurfaceColor } from './waterShading';

/** How the water in a scene looks. */
export interface WaterLook {
  readonly sky: readonly [number, number, number];
  /** Light lost per meter, per color. */
  readonly absorb: readonly [number, number, number];
  readonly tint: readonly [number, number, number];
  /** Whether anything under the water can be seen. */
  readonly clear: boolean;
  readonly ripples: number;
  readonly gravity: number;
  readonly mirrorReach: number;
  /** Height above the water that the view into it still draws. */
  readonly overlap?: number;
  /** Outline of water that goes on past the simulated part. */
  readonly shore?: readonly (readonly [number, number])[];
  readonly moving?: MovingWater;
  /** How close to the edge it runs over the scan still shows under the water. */
  readonly lipBand?: number;
  /** For a small shallow pool: the splats around it, which are all the view into it needs to draw. */
  readonly nearby?: GaussianSplatScene;
  /** For a swimming pool: the floor and walls that show under its water, in place of any splats. */
  readonly basin?: PoolBasin;
  /** Splats in the mirror image, from the front of the scene's list. A rippled lake needs few. */
  readonly mirrorSplats?: number;
  /** Number of static scan splats before any appended moving-water splats. */
  readonly staticCount?: number;
}

function firstSplats(scene: GaussianSplatScene, count = scene.count, staticCount = scene.count): GaussianSplatScene {
  const limit = Math.min(scene.count, count, staticCount);
  return limit >= scene.count ? scene : { ...scene, count: limit };
}

/** Size of the mirror image relative to the screen. */
const MIRROR_SCALE = 0.5;
/** How much more than the screen the view into the water covers, since bent light looks past its edge. */
const OVERSCAN = 1.2;

function matricesEqual(a: Float32Array | readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < 16; i++) if (Math.abs(a[i] - b[i]) > 1e-5) return false;
  return true;
}

/**
 * Draws a splat scene with water in it.
 *
 * Splats are see-through and leave nothing in the depth buffer, so water cannot simply be blended
 * over them. Each frame is drawn in three passes with the same splats: what is under water, the
 * mirror image, and then the scene itself, where the water surface is solid, shows the first two
 * and hides the splats behind it.
 */
export class WaterView {
  readonly group = new THREE.Group();
  readonly splats: WebGPUSplatMesh;
  readonly shading: WaterShading;
  /** Runtime quality scales (1.0 / 0.5 / 1 match full quality). */
  belowScale = 1;
  mirrorScale = MIRROR_SCALE;
  mirrorEvery = 1;

  private readonly mirrorSplats: WebGPUSplatMesh;
  /** What the view into a small pool draws instead of the whole scene. */
  private poolSplats: WebGPUSplatMesh | null = null;
  private readonly below: THREE.RenderTarget;
  private readonly mirror: THREE.RenderTarget;
  private readonly mirrorCamera = new THREE.PerspectiveCamera();
  private readonly wideCamera = new THREE.PerspectiveCamera();
  private readonly viewProjection = new THREE.Matrix4();
  private readonly mirrorViewProjection = new THREE.Matrix4();
  private readonly surface: THREE.Mesh;
  /** Open water past the simulated part. */
  private readonly skirt: THREE.Mesh;
  private readonly surfaceColor: ReturnType<typeof createSurfaceColor>;
  private readonly stream: THREE.Mesh;
  private balls: THREE.Mesh | null = null;
  private basin: Basin | null = null;
  private clear = true;
  private belowCleared = false;
  private mirrorReady = false;
  private lastMirrorLevel = NaN;
  private lastMirrorOrder = -1;
  private readonly lastMirrorVP = new Float32Array(16);
  private mirrorFrame = 0;
  private skirtOn = false;
  private readonly savedColor = new THREE.Color();

  constructor(sceneData: GaussianSplatScene, sim: WaterSim, look: WaterLook, private readonly options: WebGPUSplatOptions = {}) {
    this.shading = new WaterShading(sim.surfaceMap, sim.causticMap);
    this.shading.walled = look.basin !== undefined;
    this.follow(look);
    this.splats = new WebGPUSplatMesh(sceneData, { ...options, shading: this.shading.splats });
    // Reflections only draw static scan splats above the water level, so they share the packed texture
    // and use a minimal two-instruction clip shader without moving-water code.
    this.mirrorSplats = new WebGPUSplatMesh(firstSplats(sceneData, look.mirrorSplats, look.staticCount), {
      ...options,
      sharedData: this.splats.sharedData,
      shading: this.shading.mirrorSplats
    });
    this.mirrorSplats.mesh.visible = false;
    this.coverWith(look.moving);

    const target = (w: number, h: number) =>
      new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: true });
    this.below = target(4, 4);
    this.mirror = target(16, 16);
    this.surfaceColor = createSurfaceColor(this.shading, {
      below: this.below.texture,
      mirror: this.mirror.texture,
      viewProjection: this.viewProjection,
      mirrorViewProjection: this.mirrorViewProjection
    });

    this.surface = new THREE.Mesh(new THREE.BufferGeometry(), this.createSurfaceMaterial());
    this.surface.name = 'WaterSurface';
    this.surface.frustumCulled = false;
    this.surface.renderOrder = 5;
    this.skirt = new THREE.Mesh(new THREE.BufferGeometry(), this.createSkirtMaterial());
    this.skirt.name = 'WaterSkirt';
    this.skirt.frustumCulled = false;
    this.skirt.renderOrder = 5;
    this.skirt.visible = false;
    this.stream = new THREE.Mesh(
      new THREE.CylinderGeometry(0.05, 0.09, 1, 32, 1, true),
      this.createStreamMaterial()
    );
    this.stream.visible = false;
    this.stream.renderOrder = 24;
    this.group.add(this.surface, this.skirt, this.stream, this.splats.mesh, this.mirrorSplats.mesh);
    this.use(sim, look);
    this.lookInto(look.nearby);
  }

  private follow({ moving, nearby }: WaterLook): void {
    this.shading.splats.place = moving && ((splat) => moving.place(splat));
    this.shading.shallow = nearby !== undefined;
    this.shading.paint = moving?.paint && ((world, color) => moving.paint!(world, color));
  }

  /** Every scene gets its own material, so this comes after each one. */
  private coverWith(moving: MovingWater | undefined): void {
    if (!moving?.cover) return;
    this.splats.material.opacityNode = moving.cover(this.splats.material.opacityNode as Node<'float'>);
  }

  private lookInto(nearby: GaussianSplatScene | undefined): void {
    if (this.poolSplats) {
      this.group.remove(this.poolSplats.mesh);
      this.poolSplats.dispose();
    }
    this.poolSplats = null;
    if (!nearby) return;
    this.poolSplats = new WebGPUSplatMesh(nearby, { ...this.options, shading: this.shading.belowSplats });
    this.poolSplats.mesh.visible = false;
    this.group.add(this.poolSplats.mesh);
  }

  /** Switches to a new simulation, e.g. after another scene loads. */
  use(sim: WaterSim, look: WaterLook, sceneData?: GaussianSplatScene): void {
    const { shading } = this;
    shading.use(sim);
    if (this.clear !== look.clear) this.belowCleared = false;
    this.clear = look.clear;
    this.mirrorReady = false;
    shading.absorb.value.set(...look.absorb);
    shading.tint.value.set(...look.tint);
    shading.ripples.value = look.ripples;
    shading.gravity.value = look.gravity;
    shading.mirrorReach.value = look.mirrorReach;
    shading.overlap.value = look.overlap ?? 0.05;
    this.surfaceColor.sky.value.set(...look.sky);
    shading.lipBand.value = look.lipBand ?? 0.07;
    this.skirt.visible = this.skirtOn = look.shore !== undefined;
    if (look.shore) {
      this.skirt.geometry.dispose();
      const flat = new THREE.ShapeGeometry(new THREE.Shape(look.shore.map(([x, z]) => new THREE.Vector2(x, -z))));
      this.skirt.geometry = flat.rotateX(-Math.PI / 2);
    }
    if (sceneData) {
      // Read when the material is built, so it has to be in place before the scene.
      this.shading.walled = look.basin !== undefined;
      this.follow(look);
      this.splats.setScene(sceneData);
      this.mirrorSplats.setScene(firstSplats(sceneData, look.mirrorSplats, look.staticCount), this.splats.sharedData);
      this.coverWith(look.moving);
      this.lookInto(look.nearby);
    }
    const [w, d] = sim.size;
    const { x0, z0 } = sim.bed;
    this.surface.geometry.dispose();
    const plane = new THREE.PlaneGeometry(w, d, sim.bed.nx, sim.bed.nz);
    plane.rotateX(-Math.PI / 2);
    plane.translate(x0 + w / 2, 0, z0 + d / 2);
    this.surface.geometry = plane;
    if (this.balls) {
      this.group.remove(this.balls);
      this.balls.geometry.dispose();
      (this.balls.material as THREE.Material).dispose();
    }
    this.balls = this.createBalls(sim.ballAttribute);
    this.group.add(this.balls);
    if (this.basin) {
      this.group.remove(this.basin.mesh);
      this.basin.dispose();
    }
    this.basin = look.basin ? new Basin(shading, look.basin) : null;
    if (this.basin) this.group.add(this.basin.mesh);
    shading.rim.value = look.basin?.rim ?? 0;
  }

  /** Shows the pouring stream above the hose, or hides it. */
  setStream(at: readonly [number, number] | null, fromY = 0, toY = 0): void {
    this.stream.visible = at !== null && fromY > toY;
    if (!at) return;
    this.stream.position.set(at[0], (fromY + toY) / 2, at[1]);
    this.stream.scale.set(1, Math.max(0.01, fromY - toY), 1);
  }

  /** Falling water: clear in the middle, bright at the rim, with streaks running down it. */
  private createStreamMaterial(): MeshBasicNodeMaterial {
    const material = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
    const around = uv().x.mul(Math.PI * 2);
    const fall = uv().y.mul(5).add(time.mul(4.5));
    const streaks = sin(around.mul(5).add(sin(fall).mul(0.9)))
      .mul(sin(around.mul(9).sub(fall.mul(0.7))))
      .mul(0.5)
      .add(0.5);
    const rim = float(1).sub(abs(normalView.z));
    material.colorNode = mix(vec3(0.3, 0.52, 0.56), vec3(0.95, 1, 1), streaks.mul(0.55).add(rim.mul(0.3)));
    material.opacityNode = float(0.12)
      .add(rim.mul(0.4))
      .add(streaks.pow(3).mul(0.35))
      .mul(smoothstep(1, 0.7, uv().y));
    return material;
  }

  private createSurfaceMaterial(): MeshBasicNodeMaterial {
    const material = new MeshBasicNodeMaterial();
    material.side = THREE.DoubleSide;
    const vWorld = varying(vec3(0), 'vWaterWorld');
    material.vertexNode = Fn(() => {
      const uv = this.shading.uvAt(positionLocal.xz);
      const height = this.shading.surfaceAt(uv).x;
      const world = vec3(positionLocal.x, height, positionLocal.z).toVar();
      vWorld.assign(world);
      return cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(world, 1)));
    })();
    material.colorNode = Fn(() => this.surfaceColor.top(vWorld, this.shading.surfaceAt(this.shading.uvAt(vWorld.xz))))();
    return material;
  }

  /** Flat water with wind on it, everywhere the grid does not reach. */
  private createSkirtMaterial(): MeshBasicNodeMaterial {
    const material = new MeshBasicNodeMaterial();
    material.side = THREE.DoubleSide;
    const vWorld = varying(vec3(0), 'vSkirtWorld');
    const { level, region } = this.shading;
    material.vertexNode = Fn(() => {
      const world = vec3(positionLocal.x, level, positionLocal.z).toVar();
      vWorld.assign(world);
      return cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(world, 1)));
    })();
    material.colorNode = Fn(() => {
      const at = vWorld.xz.sub(region.xy);
      If(at.x.greaterThan(0).and(at.y.greaterThan(0)).and(at.x.lessThan(region.z)).and(at.y.lessThan(region.w)), () => {
        Discard();
      });
      return this.surfaceColor.top(vWorld, vec4(level, 1, 0, 0));
    })();
    return material;
  }

  private createBalls(attr: StorageInstancedBufferAttribute): THREE.Mesh {
    const geometry = new THREE.InstancedBufferGeometry();
    const sphere = new THREE.SphereGeometry(1, 40, 28);
    geometry.index = sphere.index;
    geometry.setAttribute('position', sphere.getAttribute('position'));
    geometry.instanceCount = 0;
    const material = new MeshBasicNodeMaterial();
    const data = storage(attr, 'vec4', MAX_BALLS * 4).toReadOnly();
    const row = (k: number) => data.element(instanceIndex.mul(4).add(k));
    const vWorld = varying(vec3(0), 'vBallWorld');
    const vNormal = varying(vec3(0), 'vBallNormal');
    const vLocal = varying(vec3(0), 'vBallLocal');
    const vKind = varying(float(0), 'vBallKind');
    material.vertexNode = Fn(() => {
      const center = row(0).toVar();
      const q = row(2).toVar();
      const local = positionLocal;
      const turned = local.add(cross(q.xyz, cross(q.xyz, local).add(local.mul(q.w))).mul(2));
      const world = center.xyz.add(turned.mul(center.w)).toVar();
      vWorld.assign(world);
      vNormal.assign(turned);
      vLocal.assign(local);
      vKind.assign(row(3).x);
      return cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(world, 1)));
    })();
    material.colorNode = Fn(() => {
      const n = normalize(vNormal);
      const p = normalize(vLocal);
      const wedge = floor(mod(atan(p.z, p.x).div(Math.PI * 2).add(1), 1).mul(6));
      const beach = select(
        abs(p.y).greaterThan(0.94).or(mod(wedge, 2).lessThan(0.5)),
        vec3(0.86, 0.85, 0.8),
        select(wedge.lessThan(2), vec3(0.75, 0.05, 0.04), select(wedge.lessThan(4), vec3(0.9, 0.5, 0.02), vec3(0.02, 0.16, 0.55)))
      );
      const buoy = mix(vec3(0.85, 0.14, 0.01), vec3(0.88, 0.87, 0.82), smoothstep(0.2, 0.16, abs(p.y)));
      const base = select(vKind.lessThan(0.5), beach, select(vKind.lessThan(1.5), buoy, vec3(0.2, 0.21, 0.23)));
      const sun = this.shading.sun;
      const toEye = normalize(cameraPosition.sub(vWorld));
      const half = normalize(toEye.add(sun));
      const shine = max(dot(n, half), 0).pow(select(vKind.lessThan(1.5), float(60), float(220)));
      const gloss = select(vKind.lessThan(1.5), float(0.35), float(1.6));
      const lit = base.mul(max(dot(n, sun), 0).mul(1.15).add(n.y.mul(0.18).add(0.42))).add(shine.mul(gloss));
      return this.shading.shade(vWorld, lit);
    })();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'WaterBalls';
    mesh.frustumCulled = false;
    mesh.renderOrder = 8;
    return mesh;
  }

  /** Adjusts runtime draw limits without rebuilding GPU textures or shaders. */
  setQuality(opts: {
    belowScale: number;
    mirrorScale: number;
    mirrorEvery: number;
    maxRadiusPx: number;
    scanLimit?: number;
    tailStart?: number;
    mirrorLimit?: number;
  }): void {
    this.belowScale = opts.belowScale;
    this.mirrorScale = opts.mirrorScale;
    this.mirrorEvery = Math.max(1, Math.round(opts.mirrorEvery));
    this.splats.setMaxRadiusPx(opts.maxRadiusPx);
    this.mirrorSplats.setMaxRadiusPx(opts.maxRadiusPx);
    this.poolSplats?.setMaxRadiusPx(opts.maxRadiusPx);
    if (opts.scanLimit !== undefined) this.splats.setDrawRange(opts.scanLimit, opts.tailStart);
    if (opts.mirrorLimit !== undefined) this.mirrorSplats.setDrawRange(opts.mirrorLimit);
  }

  /** Draws the two helper images and leaves everything ready for the normal frame. */
  render(
    renderer: WebGPURenderer,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    width: number,
    height: number,
    ballCount: number
  ): void {
    const w = Math.max(16, Math.round(width));
    const h = Math.max(16, Math.round(height));
    const bw = this.clear ? Math.max(16, Math.round(w * this.belowScale)) : 4;
    const bh = this.clear ? Math.max(16, Math.round(h * this.belowScale)) : 4;
    if (this.below.width !== bw || this.below.height !== bh) {
      this.below.setSize(bw, bh);
      this.belowCleared = false;
    }
    const mw = Math.max(8, Math.round(w * this.mirrorScale));
    const mh = Math.max(8, Math.round(h * this.mirrorScale));
    if (this.mirror.width !== mw || this.mirror.height !== mh) {
      this.mirror.setSize(mw, mh);
      this.mirrorReady = false;
    }
    if (this.balls) {
      (this.balls.geometry as THREE.InstancedBufferGeometry).instanceCount = ballCount;
      this.balls.visible = ballCount > 0;
    }
    const wide = this.wideCamera;
    wide.copy(camera, false);
    wide.fov = 2 * THREE.MathUtils.radToDeg(Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * OVERSCAN));
    wide.updateProjectionMatrix();
    camera.matrixWorld.decompose(wide.position, wide.quaternion, wide.scale);
    wide.updateMatrixWorld(true);
    this.viewProjection.multiplyMatrices(wide.projectionMatrix, wide.matrixWorldInverse);
    const inside = this.poolSplats ?? this.splats;
    if (this.clear && !this.basin) inside.update(wide, bw, bh);
    this.aimMirror(camera);
    this.mirrorSplats.update(this.mirrorCamera, mw, mh);

    const level = this.shading.level.value;
    const mirrorMoved =
      !this.mirrorReady ||
      ballCount > 0 ||
      !(Math.abs(level - this.lastMirrorLevel) <= 1e-4) ||
      this.mirrorSplats.orderVersion !== this.lastMirrorOrder ||
      !matricesEqual(this.lastMirrorVP, this.mirrorViewProjection.elements);
    const renderBelow = this.clear || !this.belowCleared;
    const renderMirror =
      !this.mirrorReady ||
      (mirrorMoved && (this.mirrorEvery <= 1 || this.mirrorFrame % this.mirrorEvery === 0));
    this.mirrorFrame++;

    if (renderBelow || renderMirror) {
      const { background, backgroundNode } = scene as BackdropScene;
      const alpha = renderer.getClearAlpha();
      renderer.getClearColor(this.savedColor as never);
      const streaming = this.stream.visible;
      scene.background = null;
      (scene as BackdropScene).backgroundNode = null;
      renderer.setClearColor(0x000000, 0);
      this.surface.visible = false;
      this.skirt.visible = false;
      this.stream.visible = false;

      if (renderBelow) {
        this.shading.pass.value = WATER_PASS.below;
        this.splats.mesh.visible = false;
        inside.mesh.visible = this.basin === null;
        renderer.setRenderTarget(this.below);
        // Nothing shows through a murky lake, so its 4×4 target is cleared once and skipped thereafter.
        if (this.clear) renderer.render(scene, wide);
        else renderer.clear();
        this.belowCleared = true;
        inside.mesh.visible = false;
      }

      if (renderMirror) {
        this.shading.pass.value = WATER_PASS.mirror;
        this.splats.mesh.visible = false;
        this.mirrorSplats.mesh.visible = true;
        renderer.setRenderTarget(this.mirror);
        renderer.render(scene, this.mirrorCamera);
        this.mirrorSplats.mesh.visible = false;
        this.mirrorReady = true;
        this.lastMirrorLevel = level;
        this.lastMirrorOrder = this.mirrorSplats.orderVersion;
        this.lastMirrorVP.set(this.mirrorViewProjection.elements);
      }

      renderer.setRenderTarget(null);
      renderer.setClearColor(this.savedColor, alpha);
      scene.background = background;
      (scene as BackdropScene).backgroundNode = backgroundNode;
      this.surface.visible = true;
      this.skirt.visible = this.skirtOn;
      this.stream.visible = streaming;
    }

    this.shading.pass.value = WATER_PASS.above;
    this.splats.mesh.visible = true;
    this.splats.update(camera, w, h);
  }

  /** Places the second camera under the water, looking up at what the surface reflects. */
  private aimMirror(camera: THREE.PerspectiveCamera): void {
    const level = this.shading.level.value;
    const e = camera.matrixWorld.elements;
    const m = this.mirrorCamera;
    m.fov = camera.fov;
    m.aspect = camera.aspect;
    m.near = camera.near;
    m.far = camera.far;
    m.coordinateSystem = camera.coordinateSystem;
    // Seen from under the water left and right swap, and so does a view shifted beside a panel.
    const { view } = camera;
    if (view?.enabled) m.setViewOffset(view.fullWidth, view.fullHeight, -view.offsetX, view.offsetY, view.width, view.height);
    else m.clearViewOffset();
    m.position.set(e[12], 2 * level - e[13], e[14]);
    m.up.set(e[4], -e[5], e[6]);
    m.lookAt(e[12] - e[8], 2 * level - (e[13] - e[9]), e[14] - e[10]);
    m.updateProjectionMatrix();
    m.updateMatrixWorld(true);
    this.mirrorViewProjection.multiplyMatrices(m.projectionMatrix, m.matrixWorldInverse);
  }

  dispose(): void {
    this.splats.dispose();
    this.mirrorSplats.dispose();
    this.poolSplats?.dispose();
    this.basin?.dispose();
    this.shading.dispose();
    this.below.dispose();
    this.mirror.dispose();
    for (const mesh of [this.surface, this.skirt, this.stream, this.balls]) {
      if (!mesh) continue;
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  }
}
