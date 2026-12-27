import * as T from 'three';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { decodeTrimeshBuffers, type ColliderEntryV1 as Entry, type Vec3 } from '@splat-tools/contracts';
import type { ExtractedCollisionHull } from '@splat-tools/io';
import type { SplatView } from '../../play/src/splat/SplatView';

export const SURFACES = ['Wire', 'Filled', 'Off'] as const;
export type Surface = (typeof SURFACES)[number];
export type GizmoMode = 'translate' | 'rotate' | 'scale';

/** Everything here is drawn over the splat, which leaves no depth to hide behind. */
export const OVER = 30;

export interface SolidView {
  readonly entries: readonly Entry[];
  readonly selected: string;
  readonly surface: Surface;
  /** Corners of a patch clicked so far. */
  readonly corners: readonly Vec3[] | null;
}

function geometry({ kind, dimensions: [x, y, z], mesh }: Entry): T.BufferGeometry {
  switch (kind) {
    case 'sphere':
      return new T.SphereGeometry(x);
    case 'cylinder':
      return new T.CylinderGeometry(x, x, 2 * y, 32);
    case 'capsule':
      return new T.CapsuleGeometry(x, 2 * y, 8, 24).rotateZ(Math.PI / 2);
    case 'plane':
      // With no height at all its light would be upside down.
      return new T.BoxGeometry(x, x * 1e-4, z);
    case 'trimesh': {
      const { positions, indices } = (mesh && decodeTrimeshBuffers(mesh)) ?? { positions: new Float32Array(), indices: new Uint32Array() };
      const form = new T.BufferGeometry().setAttribute('position', new T.BufferAttribute(positions, 3)).setIndex(new T.BufferAttribute(indices, 1));
      form.scale(x, y, z).computeVertexNormals();
      return form;
    }
    default:
      return new T.BoxGeometry(2 * x, 2 * y, 2 * z);
  }
}

function clear(group: T.Group): void {
  for (const mesh of [...group.children] as T.Mesh[]) {
    mesh.geometry.dispose();
    (mesh.material as T.Material).dispose();
    group.remove(mesh);
  }
}

/** The solid part of a splat: a shell read from it, and shapes placed by hand. */
export class Solid {
  readonly gizmo: TransformControls;
  /** Reports where a shape was moved, turned or stretched to. */
  onMoved: ((id: string, to: Pick<Entry, 'position' | 'rotation' | 'dimensions'>) => void) | null = null;

  private readonly group = new T.Group();
  private readonly shell = new T.Group();
  private readonly shapes = new T.Group();
  private readonly dots = new T.Group();
  private readonly lights = new T.Group();
  private entries: readonly Entry[] = [];
  private long = 10;

  constructor(private readonly stage: SplatView) {
    this.gizmo = new TransformControls(stage.camera, stage.canvas);
    this.gizmo.addEventListener('change', () => stage.wake());
    this.gizmo.addEventListener('dragging-changed', (e) => {
      stage.orbit.enabled = !e.value;
    });
    this.gizmo.addEventListener('mouseUp', () => this.moved());
    const sun = new T.DirectionalLight(0xffffff, 2.2);
    sun.position.set(0.5, 1, 0.8);
    this.lights.add(sun, new T.HemisphereLight(0xffffff, 0x20364a, 1.6));
    this.group.add(this.shell, this.shapes, this.dots, this.lights);
    stage.scene.add(this.group, this.gizmo.getHelper());
  }

  /** Whether a pointer is on the handles of the selected shape. */
  get grabbed(): boolean {
    return this.gizmo.axis !== null;
  }

  /** Draws the shell. */
  build(hull: ExtractedCollisionHull, long: number): void {
    this.long = long;
    clear(this.shell);
    if (hull.triangleCount > 0) {
      const form = new T.BufferGeometry()
        .setAttribute('position', new T.BufferAttribute(hull.positions, 3))
        .setIndex(new T.BufferAttribute(hull.indices, 1));
      form.computeVertexNormals();
      // Drawn first and without color, so the wires on the far side stay hidden.
      const front = new T.Mesh(form, new T.MeshBasicMaterial({ colorWrite: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
      const wire = new T.Mesh(form, new T.MeshBasicMaterial({ color: 0x38bdf8, wireframe: true, transparent: true, opacity: 0.4, depthWrite: false }));
      const filled = new T.Mesh(form, new T.MeshLambertMaterial({ color: 0x2f9fd0, transparent: true, opacity: 0.86, flatShading: true }));
      front.renderOrder = OVER;
      wire.renderOrder = filled.renderOrder = OVER + 1;
      // Both kinds of pass must stay in one list, or the order above does not hold.
      front.material.transparent = true;
      wire.name = 'Wire';
      filled.name = 'Filled';
      this.shell.add(front, wire, filled);
    }
  }

  sync({ entries, selected, surface, corners }: SolidView): void {
    this.entries = entries;
    for (const mesh of this.shell.children) if (mesh.name) mesh.visible = mesh.name === surface;
    this.gizmo.detach();
    clear(this.shapes);
    clear(this.dots);
    for (const e of entries) {
      const on = e.id === selected;
      const mesh = new T.Mesh(
        geometry(e),
        new T.MeshLambertMaterial({ color: on ? 0xffb64b : 0x45e8bc, transparent: true, opacity: 0.6 })
      );
      mesh.position.fromArray(e.position);
      if (e.rotation) mesh.quaternion.fromArray(e.rotation);
      else mesh.rotation.y = e.rotationY ?? 0;
      mesh.name = e.id;
      mesh.renderOrder = OVER + 2;
      this.shapes.add(mesh);
      if (on && !corners) this.gizmo.attach(mesh);
    }
    for (const at of corners ?? []) {
      const dot = new T.Mesh(new T.SphereGeometry(this.long * 0.004, 12, 8), new T.MeshBasicMaterial({ color: 0xffb64b, depthTest: false, transparent: true }));
      dot.position.fromArray(at);
      dot.renderOrder = OVER + 5;
      this.dots.add(dot);
    }
    this.stage.wake();
  }

  /** The shape a line of sight meets first. */
  shapeOn(ray: T.Ray): string {
    const caster = new T.Raycaster(ray.origin, ray.direction);
    return caster.intersectObjects(this.shapes.children)[0]?.object.name ?? '';
  }

  private moved(): void {
    const mesh = this.gizmo.object;
    const e = this.entries.find((it) => it.id === mesh?.name);
    if (!mesh || !e) return;
    const [x, y, z] = mesh.scale.toArray().map((v) => Math.max(0.01, Math.abs(v)));
    const by: Record<string, Vec3> = {
      sphere: [Math.max(x, y, z), 1, 1],
      capsule: [Math.max(y, z), x, 1],
      cylinder: [Math.max(x, z), y, 1]
    };
    const scale = by[e.kind] ?? [x, y, z];
    this.onMoved?.(e.id, {
      position: mesh.position.toArray(),
      rotation: mesh.quaternion.toArray() as Entry['rotation'],
      dimensions: e.dimensions.map((v, k) => v * scale[k]) as Vec3
    });
  }

  dispose(): void {
    this.gizmo.detach();
    this.gizmo.dispose();
    [this.shell, this.shapes, this.dots].forEach(clear);
  }
}
