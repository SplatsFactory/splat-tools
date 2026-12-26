import * as THREE from 'three';
import { MeshBasicNodeMaterial, type StorageInstancedBufferAttribute, type WebGPURenderer } from 'three/webgpu';
import {
  Fn,
  abs,
  atan,
  attribute,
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
import { WebGPUSplatMesh, type WebGPUSplatOptions } from '../../splat/WebGPUSplatMesh';
import type { GaussianSplatScene } from '../../splat/types';
import { MAX_BALLS } from './waterWgsl';
import type { WaterSim } from './WaterSim';
import { WATER_PASS, WaterShading, createSurfaceColor } from './waterShading';

/** Size of the mirror image relative to the screen. */
const MIRROR_SCALE = 0.5;
/** How much more than the screen the view into the water covers, since bent light looks past its edge. */
const OVERSCAN = 1.2;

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

  private readonly mirrorSplats: WebGPUSplatMesh;
  private readonly below: THREE.RenderTarget;
  private readonly mirror: THREE.RenderTarget;
  private readonly mirrorCamera = new THREE.PerspectiveCamera();
  private readonly wideCamera = new THREE.PerspectiveCamera();
  private readonly viewProjection = new THREE.Matrix4();
  private readonly mirrorViewProjection = new THREE.Matrix4();
  private readonly surface: THREE.Mesh;
  private readonly sides: THREE.Mesh;
  private readonly surfaceColor: ReturnType<typeof createSurfaceColor>;
  private readonly stream: THREE.Mesh;
  private balls: THREE.Mesh | null = null;
  private readonly savedColor = new THREE.Color();

  constructor(sceneData: GaussianSplatScene, sim: WaterSim, options: WebGPUSplatOptions = {}) {
    this.shading = new WaterShading(sim.surfaceMap, sim.causticMap);
    this.splats = new WebGPUSplatMesh(sceneData, { ...options, shading: this.shading.splats });
    this.mirrorSplats = new WebGPUSplatMesh(sceneData, { ...options, shading: this.shading.splats });
    this.mirrorSplats.mesh.visible = false;

    const target = () =>
      new THREE.RenderTarget(16, 16, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: true });
    this.below = target();
    this.mirror = target();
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
    this.sides = new THREE.Mesh(new THREE.BufferGeometry(), this.createSideMaterial());
    this.sides.name = 'WaterSides';
    this.sides.frustumCulled = false;
    this.sides.renderOrder = 5;
    this.stream = new THREE.Mesh(
      new THREE.CylinderGeometry(0.05, 0.09, 1, 32, 1, true),
      this.createStreamMaterial()
    );
    this.stream.visible = false;
    this.stream.renderOrder = 24;
    this.group.add(this.surface, this.sides, this.stream, this.splats.mesh, this.mirrorSplats.mesh);
    this.use(sim);
  }

  /** Switches to a new simulation, e.g. after another scene loads. */
  use(sim: WaterSim, sceneData?: GaussianSplatScene): void {
    this.shading.use(sim);
    if (sceneData) {
      this.splats.setScene(sceneData);
      this.mirrorSplats.setScene(sceneData);
    }
    const [w, d] = sim.size;
    const { x0, z0, floorY } = sim.bed;
    this.surface.geometry.dispose();
    const plane = new THREE.PlaneGeometry(w, d, sim.bed.nx, sim.bed.nz);
    plane.rotateX(-Math.PI / 2);
    plane.translate(x0 + w / 2, 0, z0 + d / 2);
    this.surface.geometry = plane;
    this.sides.geometry.dispose();
    this.sides.geometry = createSides(x0, z0, w, d, floorY - 0.12);
    if (this.balls) {
      this.group.remove(this.balls);
      this.balls.geometry.dispose();
      (this.balls.material as THREE.Material).dispose();
    }
    this.balls = this.createBalls(sim.ballAttribute);
    this.group.add(this.balls);
  }

  setSky(r: number, g: number, b: number): void {
    this.surfaceColor.sky.value.set(r, g, b);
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
    material.colorNode = this.surfaceColor.top(vWorld);
    return material;
  }

  private createSideMaterial(): MeshBasicNodeMaterial {
    const material = new MeshBasicNodeMaterial();
    material.side = THREE.FrontSide;
    const vWorld = varying(vec3(0), 'vSideWorld');
    const vOut = varying(vec3(0), 'vSideOut');
    material.vertexNode = Fn(() => {
      const outward = attribute<'vec3'>('normal', 'vec3');
      const crest = this.shading.crest;
      const world = vec3(positionLocal.x, select(positionLocal.y.greaterThan(0.5), crest, positionLocal.y), positionLocal.z).toVar();
      vWorld.assign(world);
      vOut.assign(outward);
      return cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(world, 1)));
    })();
    material.colorNode = this.surfaceColor.side(vWorld, vOut);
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
    if (this.below.width !== w || this.below.height !== h) {
      this.below.setSize(w, h);
      this.mirror.setSize(Math.max(8, Math.round(w * MIRROR_SCALE)), Math.max(8, Math.round(h * MIRROR_SCALE)));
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
    this.splats.update(wide, w, h);
    this.aimMirror(camera);
    this.mirrorSplats.update(this.mirrorCamera, this.mirror.width, this.mirror.height);

    const background = scene.background;
    const alpha = renderer.getClearAlpha();
    renderer.getClearColor(this.savedColor as never);
    const streaming = this.stream.visible;
    scene.background = null;
    renderer.setClearColor(0x000000, 0);
    this.surface.visible = false;
    this.sides.visible = false;
    this.stream.visible = false;

    this.shading.pass.value = WATER_PASS.below;
    renderer.setRenderTarget(this.below);
    renderer.render(scene, wide);
    // Same place and direction, so the splats keep their order; only the zoom goes back.
    this.splats.update(camera, w, h);

    this.shading.pass.value = WATER_PASS.mirror;
    this.splats.mesh.visible = false;
    this.mirrorSplats.mesh.visible = true;
    renderer.setRenderTarget(this.mirror);
    renderer.render(scene, this.mirrorCamera);

    renderer.setRenderTarget(null);
    renderer.setClearColor(this.savedColor, alpha);
    scene.background = background;
    this.shading.pass.value = WATER_PASS.above;
    this.mirrorSplats.mesh.visible = false;
    this.splats.mesh.visible = true;
    this.surface.visible = true;
    this.sides.visible = true;
    this.stream.visible = streaming;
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
    this.below.dispose();
    this.mirror.dispose();
    for (const mesh of [this.surface, this.sides, this.stream, this.balls]) {
      if (!mesh) continue;
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  }
}

/** Four upright walls around the water. Vertices with y = 1 are raised to the surface in the shader. */
function createSides(x0: number, z0: number, w: number, d: number, bottom: number): THREE.BufferGeometry {
  const corners: [number, number][] = [
    [x0, z0 + d],
    [x0 + w, z0 + d],
    [x0 + w, z0],
    [x0, z0]
  ];
  const outward: [number, number][] = [
    [0, 1],
    [1, 0],
    [0, -1],
    [-1, 0]
  ];
  const positions: number[] = [];
  const normals: number[] = [];
  const index: number[] = [];
  for (let k = 0; k < 4; k++) {
    const a = corners[k];
    const b = corners[(k + 1) % 4];
    const base = positions.length / 3;
    positions.push(a[0], bottom, a[1], b[0], bottom, b[1], b[0], 1, b[1], a[0], 1, a[1]);
    for (let v = 0; v < 4; v++) normals.push(outward[k][0], 0, outward[k][1]);
    index.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setIndex(index);
  return geometry;
}
