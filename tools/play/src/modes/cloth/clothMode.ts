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
  ClothScenePresetId,
  ClothSimulationParams,
  ClothSplatCloud,
  ClothStageObstacle,
  ClothVec3
} from './types';
import { CLOTH_SCENE_PRESETS } from './presets';
import { buildClothSplatBindings } from './clothBinding';
import { generateProceduralClothSplats } from './proceduralCloth';
import { ClothSplatBinder } from './ClothSplatBinder';
import { ClothSplatRenderer } from './ClothSplatRenderer';
import { ClothSimulation } from './ClothSimulation';

const KEY_LIGHT_DIR: ClothVec3 = [0.5145, 0.7483, 0.4209];
const FILL_LIGHT_DIR: ClothVec3 = [-0.6396, 0.3198, -0.7];

export const HANGINGS = ['flag', 'curtain', 'drape'] as const satisfies readonly ClothScenePresetId[];
export const WEAVES = ['silk', 'cotton', 'denim', 'canvas'] as const satisfies readonly ClothMaterialId[];
export const HANDS = ['grab', 'tear'] as const satisfies readonly ClothInteractionTool[];
/** Fastest wind, in meters a second. */
const STORM = 14;

/** A cloth of its own that hangs in a dark studio, to pull at and tear. */
export async function createHangMode(host: PlayModeHost): Promise<PlayModeController> {
  const { runtime } = host;
  const { scene, camera, orbit, renderer, device, canvas, weightsAsset } = runtime;
  if (!device) {
    throw new Error('Hanging cloth needs WebGPU, which this browser does not have.');
  }

  host.say('Weaving…');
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

  // Studio stage group (floor, grid, preset fixtures, obstacle orb, grab/tear gizmo)
  const studioGroup = new THREE.Group();
  studioGroup.name = 'PlayClothStudio';

  const floorGeo = new THREE.CircleGeometry(4.2, 64);
  floorGeo.rotateX(-Math.PI / 2);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x0e1422,
    roughness: 0.88,
    metalness: 0.08
  });
  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.position.y = -0.001;
  studioGroup.add(floorMesh);

  const gridHelper = new THREE.GridHelper(6.0, 24, 0x26364f, 0x151e30);
  gridHelper.position.y = 0.0005;
  studioGroup.add(gridHelper);

  // Flagpole fixture
  const poleGroup = new THREE.Group();
  const metalMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    roughness: 0.32,
    metalness: 0.78
  });
  const brassMat = new THREE.MeshStandardMaterial({
    color: 0xd4a64a,
    roughness: 0.28,
    metalness: 0.82
  });
  const poleShaftGeo = new THREE.CylinderGeometry(0.018, 0.022, 2.02, 20);
  const poleShaft = new THREE.Mesh(poleShaftGeo, metalMat);
  poleShaft.position.set(-0.785, 1.01, 0);
  const poleBaseGeo = new THREE.CylinderGeometry(0.11, 0.13, 0.04, 24);
  const poleBase = new THREE.Mesh(poleBaseGeo, metalMat);
  poleBase.position.set(-0.785, 0.02, 0);
  const poleFinialGeo = new THREE.SphereGeometry(0.036, 18, 14);
  const poleFinial = new THREE.Mesh(poleFinialGeo, brassMat);
  poleFinial.position.set(-0.785, 2.04, 0);
  poleGroup.add(poleShaft, poleBase, poleFinial);
  studioGroup.add(poleGroup);

  // Curtain rail fixture
  const railGroup = new THREE.Group();
  const railBarGeo = new THREE.CylinderGeometry(0.014, 0.014, 1.92, 16);
  railBarGeo.rotateZ(Math.PI / 2);
  const railBar = new THREE.Mesh(railBarGeo, brassMat);
  railBar.position.set(0, 1.665, 0);
  const railPostGeo = new THREE.CylinderGeometry(0.016, 0.02, 1.68, 16);
  const railLeft = new THREE.Mesh(railPostGeo, metalMat);
  railLeft.position.set(-0.92, 0.84, 0);
  const railRight = new THREE.Mesh(railPostGeo, metalMat);
  railRight.position.set(0.92, 0.84, 0);
  railGroup.add(railBar, railLeft, railRight);
  studioGroup.add(railGroup);

  // Obstacle orb collider mesh
  const orbGeo = new THREE.SphereGeometry(1, 28, 20);
  const orbMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    roughness: 0.35,
    metalness: 0.35
  });
  const orbMesh = new THREE.Mesh(orbGeo, orbMat);
  orbMesh.visible = false;
  studioGroup.add(orbMesh);

  // Grab / tear gizmo line
  const gizmoPositions = new Float32Array(6);
  const gizmoGeo = new THREE.BufferGeometry();
  gizmoGeo.setAttribute('position', new THREE.BufferAttribute(gizmoPositions, 3));
  const gizmoMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false });
  const gizmoLine = new THREE.Line(gizmoGeo, gizmoMat);
  gizmoLine.visible = false;
  gizmoLine.renderOrder = 40;
  studioGroup.add(gizmoLine);

  scene.add(studioGroup);

  let currentPresetId: ClothScenePresetId = 'flag';
  let currentTool: ClothInteractionTool = 'grab';
  let activeMesh: ClothMeshData = CLOTH_SCENE_PRESETS.flag.buildMesh();
  let activeSplatCount = 0;
  let paused = false;
  let tearCount = 0;
  let disposed = false;

  let obstacle: ClothStageObstacle = {
    enabled: CLOTH_SCENE_PRESETS.flag.defaultObstacle.enabled,
    center: [...CLOTH_SCENE_PRESETS.flag.defaultObstacle.center] as ClothVec3,
    radius: CLOTH_SCENE_PRESETS.flag.defaultObstacle.radius
  };

  const params: ClothSimulationParams = {
    windSpeed: CLOTH_SCENE_PRESETS.flag.defaultWindSpeed,
    windAngleDeg: CLOTH_SCENE_PRESETS.flag.defaultWindAngleDeg,
    gustsEnabled: true,
    relightStrength: 0.85,
    splatScale: 1.0,
    showWireframe: false,
    obstacleEnabled: obstacle.enabled,
    material: CLOTH_SCENE_PRESETS.flag.defaultMaterial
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

  const syncFixtures = () => {
    poleGroup.visible = currentPresetId === 'flag';
    railGroup.visible = currentPresetId === 'curtain';
    orbMesh.visible = obstacle.enabled;
    orbMesh.position.set(obstacle.center[0], obstacle.center[1], obstacle.center[2]);
    orbMesh.scale.setScalar(obstacle.radius);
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

  const loadPreset = (presetId: ClothScenePresetId) => {
    currentPresetId = presetId;
    const cfg = CLOTH_SCENE_PRESETS[presetId];
    activeMesh = cfg.buildMesh();
    tearCount = 0;

    params.material = cfg.defaultMaterial;
    params.windSpeed = cfg.defaultWindSpeed;
    params.windAngleDeg = cfg.defaultWindAngleDeg;
    obstacle = {
      enabled: cfg.defaultObstacle.enabled,
      center: [...cfg.defaultObstacle.center] as ClothVec3,
      radius: cfg.defaultObstacle.radius
    };
    params.obstacleEnabled = obstacle.enabled;

    runtime.configureCamera(cfg.cameraPos, cfg.cameraTarget, {
      fov: 44,
      near: 0.05,
      far: 40,
      minDistance: 0.55,
      maxDistance: 8.0,
      maxPolarAngle: Math.PI * 0.495,
      dampingFactor: 0.08
    });

    sim.loadCloth(activeMesh, params.material, obstacle);
    syncFixtures();

    bindAndUploadCloud(generateProceduralClothSplats(activeMesh, presetId, { targetCount: cfg.targetSplats }), activeMesh);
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

  loadPreset('flag');

  return {
    modeId: 'hang',
    stepFrame(dt, viewportWidth, viewportHeight) {
      if (disposed) return;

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
      preset: currentPresetId,
      tool: currentTool,
      material: params.material,
      wind: Math.min(1, params.windSpeed / STORM),
      pinned: sim.pinned,
      canPin: activeMesh.pinnedVertices.length > 0,
      paused,
      orb: params.obstacleEnabled,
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
        case 'hang': {
          const preset = HANGINGS.find((h) => h === args.preset);
          if (!preset) throw new Error('Unknown cloth');
          return loadPreset(preset);
        }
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
          if (args.orb !== undefined) {
            params.obstacleEnabled = args.orb === true;
            obstacle = { ...obstacle, enabled: params.obstacleEnabled };
            sim.setObstacle(obstacle);
            syncFixtures();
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
    reset: () => loadPreset(currentPresetId),
    // The open splat is not in this studio.
    look: () => null,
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

      scene.remove(studioGroup);
      floorGeo.dispose();
      floorMat.dispose();
      gridHelper.dispose();
      poleShaftGeo.dispose();
      poleBaseGeo.dispose();
      poleFinialGeo.dispose();
      railBarGeo.dispose();
      railPostGeo.dispose();
      metalMat.dispose();
      brassMat.dispose();
      orbGeo.dispose();
      orbMat.dispose();
      gizmoGeo.dispose();
      gizmoMat.dispose();

      binder.dispose();
      sim.dispose();
    }
  };
}
