import { ClothPresets, createClothGrid, type ClothMaterial } from 'nedo-web-sim';
import type {
  ClothMaterialId,
  ClothMeshData,
  ClothScenePresetId,
  ClothStageObstacle,
  ClothVec3
} from './types';

export interface ClothScenePresetConfig {
  readonly id: ClothScenePresetId;
  readonly label: string;
  readonly defaultMaterial: ClothMaterialId;
  readonly defaultWindSpeed: number;
  readonly defaultWindAngleDeg: number;
  readonly defaultObstacle: ClothStageObstacle;
  readonly cameraPos: ClothVec3;
  readonly cameraTarget: ClothVec3;
  /** Sorting takes a power of two: 131,072 here, and 65,536 for a phone, which gets a third. */
  readonly targetSplats: number;
  buildMesh(): ClothMeshData;
}

export function getClothMaterial(id: ClothMaterialId): ClothMaterial {
  const base = ClothPresets[id];
  return {
    ...base,
    // Woven cloth hardly stretches. With the solver's own values a flag pulls out like rubber in a gust.
    triKe: 100,
    triKa: 100,
    strainDamping: id === 'silk' ? 0.0008 : id === 'cotton' ? 0.0014 : 0.0022
  };
}

export const CLOTH_SCENE_PRESETS: Record<ClothScenePresetId, ClothScenePresetConfig> = {
  flag: {
    id: 'flag',
    label: 'Woven Flag',
    defaultMaterial: 'cotton',
    defaultWindSpeed: 6.0,
    defaultWindAngleDeg: 14,
    defaultObstacle: { enabled: false, center: [0.05, 1.15, 0.18], radius: 0.21 },
    cameraPos: [0.62, 1.32, 3.3],
    cameraTarget: [0.26, 1.12, 0.0],
    targetSplats: 126000,
    buildMesh(): ClothMeshData {
      const segmentsX = 32;
      const segmentsY = 20;
      const grid = createClothGrid({
        width: 1.5,
        height: 0.96,
        segmentsX,
        segmentsY,
        center: [-0.03, 1.38, 0],
        orientation: 'xy'
      });
      const cols = segmentsX + 1;
      const pinnedVertices: number[] = [];
      for (let r = 0; r <= segmentsY; r++) {
        pinnedVertices.push(r * cols);
      }
      return {
        positions: grid.positions,
        triangles: grid.triangles,
        uvs: grid.uvs,
        vertexCount: grid.vertexCount,
        triangleCount: grid.triangleCount,
        pinnedVertices
      };
    }
  },

  curtain: {
    id: 'curtain',
    label: 'Silk Curtain',
    defaultMaterial: 'silk',
    defaultWindSpeed: 0.7,
    defaultWindAngleDeg: 82,
    defaultObstacle: { enabled: false, center: [0.0, 0.92, -0.18], radius: 0.22 },
    cameraPos: [0.42, 1.22, 3.25],
    cameraTarget: [0.2, 0.96, 0.0],
    targetSplats: 126000,
    buildMesh(): ClothMeshData {
      const segmentsX = 30;
      const segmentsY = 24;
      const grid = createClothGrid({
        width: 1.62,
        height: 1.36,
        segmentsX,
        segmentsY,
        center: [0, 0.98, 0],
        orientation: 'xy'
      });
      // Gathered on the rod, so it hangs in folds: one for every five columns, between the rings.
      const cols = segmentsX + 1;
      for (let i = 0; i < grid.vertexCount; i++) {
        grid.positions[i * 3 + 2] = 0.055 * Math.sin(((i % cols) / 5) * Math.PI * 2);
      }
      const pinnedVertices: number[] = [];
      for (let c = 0; c <= segmentsX; c++) {
        if (c === 0 || c === segmentsX || c % 5 === 0) {
          pinnedVertices.push(c);
        }
      }
      return {
        positions: grid.positions,
        triangles: grid.triangles,
        uvs: grid.uvs,
        vertexCount: grid.vertexCount,
        triangleCount: grid.triangleCount,
        pinnedVertices
      };
    }
  },

  drape: {
    id: 'drape',
    label: 'Orb Drape',
    defaultMaterial: 'cotton',
    defaultWindSpeed: 0.0,
    defaultWindAngleDeg: 20,
    defaultObstacle: { enabled: true, center: [0.0, 0.68, 0.0], radius: 0.24 },
    cameraPos: [1.45, 1.38, 1.85],
    cameraTarget: [0.22, 0.58, 0.0],
    targetSplats: 126000,
    buildMesh(): ClothMeshData {
      const segmentsX = 28;
      const segmentsY = 28;
      const grid = createClothGrid({
        width: 1.16,
        height: 1.16,
        segmentsX,
        segmentsY,
        center: [0, 1.06, 0],
        orientation: 'xz'
      });
      return {
        positions: grid.positions,
        triangles: grid.triangles,
        uvs: grid.uvs,
        vertexCount: grid.vertexCount,
        triangleCount: grid.triangleCount,
        pinnedVertices: []
      };
    }
  }
};
