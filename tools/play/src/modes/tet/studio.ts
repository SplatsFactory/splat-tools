import * as THREE from 'three';

/** A color for a lit, converted picture, or one that goes to the screen exactly as written. */
export function paint(hex: number, screenColors: boolean): THREE.Color {
  return new THREE.Color().setHex(hex, screenColors ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace);
}

/** The floor, its grid and the landing ring. For scans the floor is painted, brighter in the middle. */
export function createStudio(screenColors: boolean): { group: THREE.Group; dispose(): void } {
  const group = new THREE.Group();
  group.name = screenColors ? 'PlayTetScanStudio' : 'PlayTetStudio';

  const floorGeo = new THREE.CircleGeometry(2.6, 64);
  floorGeo.rotateX(-Math.PI / 2);
  let floorMat: THREE.Material;
  if (screenColors) {
    const middle = paint(0x3a3e47, true);
    const edge = paint(0x14161c, true);
    const colors = new Float32Array(floorGeo.attributes.position.count * 3);
    for (let i = 0; i < colors.length / 3; i++) (i === 0 ? middle : edge).toArray(colors, i * 3);
    floorGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    floorMat = new THREE.MeshBasicMaterial({ vertexColors: true });
  } else {
    floorMat = new THREE.MeshStandardMaterial({ color: 0x0e1422, roughness: 0.88, metalness: 0.08 });
  }
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.position.y = -0.001;
  group.add(floor);

  const grid = screenColors
    ? new THREE.GridHelper(3.2, 24, paint(0x444a56, true), paint(0x31353e, true))
    : new THREE.GridHelper(3.2, 24, 0x26364f, 0x151e30);
  grid.position.y = 0.0005;
  group.add(grid);

  const ringGeo = new THREE.RingGeometry(0.28, 0.295, 64);
  ringGeo.rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({
    color: paint(0x38bdf8, screenColors),
    transparent: true,
    opacity: 0.24,
    side: THREE.DoubleSide
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.position.y = 0.001;
  group.add(ring);

  return {
    group,
    dispose() {
      floorGeo.dispose();
      floorMat.dispose();
      grid.dispose();
      ringGeo.dispose();
      ringMat.dispose();
    }
  };
}
