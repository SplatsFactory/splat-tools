import * as THREE from 'three';
import {
  createGeometryFromCloth,
  createThreeBinding,
  type ThreeBinding
} from 'nedo-web-sim/three';
import { finite, point3 } from '@splat-tools/ui';
import { createCancelledController, type PlayModeController, type PlayModeHost } from '../../runtime/modeTypes';
import type {
  ClothInteractionTool,
  ClothMaterialId,
  ClothMeshData,
  ClothSimulationParams,
  ClothSplatCloud,
  ClothVec3
} from './types';
import { CLOTH_SCENE_PRESETS } from './presets';
import { buildClothSplatBindings } from './clothBinding';
import { generateProceduralClothSplats } from './proceduralCloth';
import { ClothSplatBinder } from './ClothSplatBinder';
import { ClothSplatRenderer } from './ClothSplatRenderer';
import { ClothSimulation } from './ClothSimulation';
import { openSky, type BackdropScene } from '../../splat/backdrop';
import { placeOf, type ClothPlace } from '../../splat/clothPlaces';
import { loadSplat } from '../../splat/openSplat';
import { thinScene } from '../../splat/thin';
import { WebGPUSplatMesh } from '../../splat/WebGPUSplatMesh';

const KEY_LIGHT_DIR: ClothVec3 = [0.5145, 0.7483, 0.4209];
const FILL_LIGHT_DIR: ClothVec3 = [-0.6396, 0.3198, -0.7];

export const WEAVES = ['silk', 'cotton', 'denim', 'canvas'] as const satisfies readonly ClothMaterialId[];
export const HANDS = ['grab', 'tear'] as const satisfies readonly ClothInteractionTool[];
/** Fastest wind, in meters a second. */
const STORM = 14;

/** Draws no more of the place than this on a phone. */
const PHONE_SPLATS = 110_000;

/** Draws nothing itself, but hides the cloth behind it. A splat alone can't: it has no depth. */
function hidingShapes({ solid }: ClothPlace): THREE.Group {
  const group = new THREE.Group();
  const nothing = new THREE.MeshBasicMaterial({ colorWrite: false, transparent: true });
  for (const [at, half, shape] of solid) {
    const mesh = new THREE.Mesh(shape === 'ball' ? new THREE.SphereGeometry(1, 40, 28) : new THREE.CylinderGeometry(1, 1, 2, 32), nothing);
    mesh.position.set(...at);
    mesh.scale.set(...half);
    // After the splat of the place, before the cloth.
    mesh.renderOrder = 7;
    group.add(mesh);
  }
  return group;
}

/** The cloth that hangs in the open splat, to pull at and tear. */
export async function createHangMode(host: PlayModeHost): Promise<PlayModeController> {
  const { runtime, splat } = host;
  const place = placeOf(splat);
  if (!place) throw new Error(`No cloth hangs in ${splat.name}.`);
  const cfg = CLOTH_SCENE_PRESETS[place.cloth];
  const { scene, camera, orbit, renderer, device, canvas, weightsAsset } = runtime;
  const mobile = runtime.gpuProfile === 'mobile';
  if (!device) {
    throw new Error('Hanging cloth needs WebGPU, which this browser does not have.');
  }

  host.say(`Loading ${splat.name}…`);
  const cloud = await loadSplat(splat);
  if (host.isCancelled()) return createCancelledController('hang');
  const sim = new ClothSimulation(device, weightsAsset, runtime.gpuProfile);
  await sim.init();
  if (host.isCancelled()) {
    sim.dispose();
    return createCancelledController('hang');
  }

  const binder = new ClothSplatBinder(device);
  let splatRenderer: ClothSplatRenderer | null = null;
  let wireMesh: THREE.Mesh | null = null;
  let wireBinding: ThreeBinding | null = null;

  // Grab / tear gizmo line
  const gizmoPositions = new Float32Array(6);
  const gizmoGeo = new THREE.BufferGeometry();
  gizmoGeo.setAttribute('position', new THREE.BufferAttribute(gizmoPositions, 3));
  const gizmoMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false });
  const gizmoLine = new THREE.Line(gizmoGeo, gizmoMat);
  gizmoLine.visible = false;
  gizmoLine.renderOrder = 40;
  scene.add(gizmoLine);

  let currentTool: ClothInteractionTool = 'grab';
  let activeMesh: ClothMeshData = cfg.buildMesh();
  let activeSplatCount = 0;
  let paused = false;
  let tearCount = 0;
  let disposed = false;

  const params: ClothSimulationParams = {
    windSpeed: cfg.defaultWindSpeed,
    windAngleDeg: cfg.defaultWindAngleDeg,
    gustsEnabled: true,
    relightStrength: 0.85,
    splatScale: 1.0,
    showWireframe: false,
    obstacleEnabled: cfg.defaultObstacle.enabled,
    material: cfg.defaultMaterial
  };

  const setGizmoSegment = (a: ClothVec3 | null, b: ClothVec3 | null, isTear = false) => {
    if (!a || !b) {
      gizmoLine.visible = false;
      return;
    }
    gizmoPositions[0] = a[0];
    gizmoPositions[1] = a[1];
    gizmoPositions[2] = a[2];
    gizmoPositions[3] = b[0];
    gizmoPositions[4] = b[1];
    gizmoPositions[5] = b[2];
    (gizmoGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    gizmoMat.color.setHex(isTear ? 0xf87171 : 0x38bdf8);
    gizmoLine.visible = true;
  };

  const disposeWireframe = () => {
    wireBinding?.dispose();
    wireBinding = null;
    if (wireMesh) {
      scene.remove(wireMesh);
      wireMesh.geometry.dispose();
      (wireMesh.material as THREE.Material).dispose();
      wireMesh = null;
    }
  };

  const rebuildWireframe = () => {
    disposeWireframe();
    const body = sim.clothBody;
    if (!body) return;
    const geom = createGeometryFromCloth(sim.currentRestPositions, sim.currentTriangles, sim.currentUvs);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      wireframe: true,
      transparent: true,
      opacity: 0.36,
      depthTest: true
    });
    wireMesh = new THREE.Mesh(geom, mat);
    wireMesh.visible = params.showWireframe;
    wireMesh.renderOrder = 20;
    scene.add(wireMesh);

    wireBinding = createThreeBinding({
      renderer,
      world: sim.nedoWorld,
      body,
      mesh: wireMesh,
      syncNormals: false
    });
  };

  const showHand = () => canvas.classList.toggle('picking', currentTool === 'tear');

  const bindAndUploadCloud = (cloud: ClothSplatCloud, mesh: ClothMeshData) => {
    if (splatRenderer) {
      scene.remove(splatRenderer.mesh);
      splatRenderer.dispose();
      splatRenderer = null;
    }

    const bindings = buildClothSplatBindings(cloud, mesh);
    binder.uploadBindings(bindings, mesh.triangles);
    activeSplatCount = bindings.splatCount;

    if (binder.outputBuffer) {
      splatRenderer = new ClothSplatRenderer(
        renderer,
        device,
        binder.outputBuffer,
        bindings.splatCount
      );
      scene.add(splatRenderer.mesh);
    }
    rebuildWireframe();
  };

  const before = scene.background;
  scene.background = null;
  (scene as BackdropScene).backgroundNode = openSky();
  const splats = new WebGPUSplatMesh(thinScene(cloud, mobile ? PHONE_SPLATS : Infinity), { depthBias: 0, renderOrder: 5, maxRadiusPx: mobile ? 180 : 420 });
  const hides = hidingShapes(place);
  scene.add(splats.mesh, hides);
  runtime.configureCamera(host.look?.eye ?? cfg.cameraPos, host.look?.target ?? cfg.cameraTarget, {
    fov: 44,
    near: 0.05,
    far: 40,
    minDistance: 0.55,
    maxDistance: 5,
    maxPolarAngle: Math.PI * 0.495,
    maxAzimuthAngle: place.around,
    dampingFactor: 0.08
  });

  /** A new cloth, the way it hung at first. */
  const hangUp = (): void => {
    activeMesh = cfg.buildMesh();
    tearCount = 0;
    params.material = cfg.defaultMaterial;
    params.windSpeed = cfg.defaultWindSpeed;
    sim.loadCloth(activeMesh, params.material, cfg.defaultObstacle);
    const count = mobile ? Math.round(cfg.targetSplats / 3) : cfg.targetSplats;
    bindAndUploadCloud(generateProceduralClothSplats(activeMesh, cfg.id, { targetCount: count }), activeMesh);
    paused = false;
    host.changed();
  };

  const performTear = async (
    a: ClothVec3,
    b: ClothVec3,
    planeNorm: ClothVec3,
    radius = 0.068
  ): Promise<{ didTear: boolean; duplicatedVertices: number }> => {
    const res = await sim.tearAlongSegment(a, b, planeNorm, radius);
    if (disposed) return { didTear: false, duplicatedVertices: 0 };
    if (res.didTear) {
      tearCount++;
      binder.updateTriangles(res.triangles);
      binder.invalidateBindGroup();
      rebuildWireframe();
    }
    return { didTear: res.didTear, duplicatedVertices: res.duplicatedVertices };
  };

  // Pointer interaction: Grab / Yank & Tear Knife
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  const dragPlane = new THREE.Plane();
  const planeHit = new THREE.Vector3();
  const camDir = new THREE.Vector3();

  let isGrabbing = false;
  let isTearing = false;
  let tearStartPoint: ClothVec3 | null = null;
  let tearLastPoint: ClothVec3 | null = null;
  let tearPending = false;

  const updateRay = (e: PointerEvent): THREE.Ray => {
    const rect = canvas.getBoundingClientRect();
    pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, camera);
    return raycaster.ray;
  };

  const onPointerDown = (e: PointerEvent) => {
    if (disposed || e.button !== 0) return;
    const ray = updateRay(e);
    const hit = sim.pickRay(ray);
    if (!hit) return;

    camera.getWorldDirection(camDir);
    dragPlane.setFromNormalAndCoplanarPoint(camDir, new THREE.Vector3(...hit.point));

    if (currentTool === 'grab') {
      isGrabbing = true;
      orbit.enabled = false;
      canvas.setPointerCapture(e.pointerId);
      sim.startGrab(hit);
    } else if (currentTool === 'tear') {
      isTearing = true;
      orbit.enabled = false;
      canvas.setPointerCapture(e.pointerId);
      tearStartPoint = hit.point;
      tearLastPoint = hit.point;
      setGizmoSegment(tearStartPoint, tearLastPoint, true);
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (disposed || (!isGrabbing && !isTearing)) return;
    const ray = updateRay(e);
    if (!ray.intersectPlane(dragPlane, planeHit)) return;
    const pt: ClothVec3 = [planeHit.x, Math.max(0.03, planeHit.y), planeHit.z];

    if (isGrabbing) {
      sim.moveGrab(pt);
    } else if (isTearing && tearStartPoint) {
      tearLastPoint = pt;
      setGizmoSegment(tearStartPoint, tearLastPoint, true);
    }
  };

  const finishPointerAction = async (e: PointerEvent) => {
    if (disposed) return;
    if (isGrabbing) {
      isGrabbing = false;
      sim.releaseGrab();
      setGizmoSegment(null, null);
      orbit.enabled = true;
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    } else if (isTearing) {
      isTearing = false;
      orbit.enabled = true;
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);

      const a = tearStartPoint;
      const b = tearLastPoint;
      tearStartPoint = null;
      tearLastPoint = null;
      setGizmoSegment(null, null);

      if (a && b && !tearPending) {
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const dz = b[2] - a[2];
        if (Math.hypot(dx, dy, dz) > 0.04) {
          tearPending = true;
          try {
            camera.getWorldDirection(camDir);
            const stroke = new THREE.Vector3(dx, dy, dz).normalize();
            const planeNorm = new THREE.Vector3().crossVectors(stroke, camDir).normalize();
            await performTear(a, b, [planeNorm.x, planeNorm.y, planeNorm.z], 0.068);
          } finally {
            tearPending = false;
          }
        }
      }
    }
  };

  const onPointerUp = (e: PointerEvent) => {
    void finishPointerAction(e);
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);

  hangUp();

  return {
    modeId: 'hang',
    stepFrame(dt, viewportWidth, viewportHeight) {
      if (disposed) return;
      splats.update(camera, viewportWidth, viewportHeight, false);

      const grabLine = sim.getGrabLine();
      if (grabLine) {
        setGizmoSegment(grabLine.anchor, grabLine.target, false);
      } else if (!isTearing) {
        gizmoLine.visible = false;
      }

      const encoder = device.createCommandEncoder({ label: 'play-cloth-frame' });
      sim.encodeAdvance(encoder, dt, params, paused);

      const posSlice = sim.getPositionBufferView();
      const normSlice = sim.getNormalBufferView();
      if (posSlice && normSlice) {
        binder.encode(encoder, {
          posSlice,
          normSlice,
          relightStrength: params.relightStrength,
          scaleBoost: params.splatScale,
          keyLightDir: KEY_LIGHT_DIR,
          fillLightDir: FILL_LIGHT_DIR
        });
        splatRenderer?.encodeUpdate(encoder, camera, viewportWidth, viewportHeight, runtime.gpuTimer);
      }

      if (params.showWireframe && wireBinding) {
        wireBinding.update(encoder);
      }

      device.queue.submit([encoder.finish()]);
      sim.schedulePickingSnapshot();
    },
    getState: () => ({
      cloth: cfg.id,
      tool: currentTool,
      material: params.material,
      wind: Math.min(1, params.windSpeed / STORM),
      pinned: sim.pinned,
      canPin: activeMesh.pinnedVertices.length > 0,
      paused,
      wire: params.showWireframe,
      relight: params.relightStrength,
      size: params.splatScale,
      tearCount,
      splatCount: activeSplatCount,
      triangleCount: sim.triangleCount,
      vertexCount: sim.vertexCount,
      precision: sim.precision
    }),
    async run(command, args) {
      switch (command) {
        case 'setMaterial': {
          const material = WEAVES.find((w) => w === args.material);
          if (!material) throw new Error('Unknown material');
          params.material = material;
          sim.setMaterial(material);
          break;
        }
        case 'setTool': {
          const tool = HANDS.find((h) => h === args.tool);
          if (!tool) throw new Error('Unknown tool');
          currentTool = tool;
          showHand();
          break;
        }
        case 'setWind':
          params.windSpeed = finite(args.strength, 'wind', 0, 1) * STORM;
          break;
        case 'gust':
          sim.triggerWindBurst();
          break;
        case 'setPinned':
          if ((args.pinned === true) !== sim.pinned) sim.togglePins();
          break;
        case 'setLook':
          if (args.relight !== undefined) params.relightStrength = finite(args.relight, 'relight', 0, 1);
          if (args.size !== undefined) params.splatScale = finite(args.size, 'size', 0.25, 2.5);
          if (args.wire !== undefined) {
            params.showWireframe = args.wire === true;
            if (wireMesh) wireMesh.visible = params.showWireframe;
          }
          break;
        case 'tear': {
          const [a, b] = [point3(args.a), point3(args.b)] as unknown as [ClothVec3, ClothVec3];
          let normal: ClothVec3;
          if (args.normal === undefined) {
            camera.getWorldDirection(camDir);
            const n = new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]).cross(camDir).normalize();
            normal = n.lengthSq() > 1e-6 ? [n.x, n.y, n.z] : [0, 1, 0];
          } else normal = point3(args.normal) as unknown as ClothVec3;
          const torn = await performTear(a, b, normal, args.radius === undefined ? undefined : finite(args.radius, 'radius', 0.01, 1));
          host.changed();
          return { ...torn, tearCount };
        }
        default:
          throw new Error(`Cannot ${command} here`);
      }
      host.changed();
    },
    setPaused(next) {
      paused = next;
      host.changed();
    },
    reset: hangUp,
    look: () => ({ eye: camera.position.toArray(), target: orbit.target.toArray() }),
    async readTelemetry() {
      const [bodies, diagnostics] = await Promise.all([sim.nedoWorld.readTelemetry(), sim.nedoWorld.readDiagnostics()]);
      return { bodies, diagnostics };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);

      canvas.classList.remove('picking');
      orbit.enabled = true;

      disposeWireframe();
      if (splatRenderer) {
        scene.remove(splatRenderer.mesh);
        splatRenderer.dispose();
        splatRenderer = null;
      }

      scene.remove(splats.mesh, hides, gizmoLine);
      splats.dispose();
      for (const child of hides.children) (child as THREE.Mesh).geometry.dispose();
      ((hides.children[0] as THREE.Mesh).material as THREE.Material).dispose();
      (scene as BackdropScene).backgroundNode = null;
      scene.background = before;
      gizmoGeo.dispose();
      gizmoMat.dispose();

      binder.dispose();
      sim.dispose();
    }
  };
}
