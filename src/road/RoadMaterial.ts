/**
 * RoadMaterial - Three.js materials for the 3D roads and lane markings.
 *
 * Requirement 4.7: dark gray, rough asphalt-like surface.
 * Optional task 6.2: procedural asphalt texture mapping.
 * Optional task 6.4: vertex-color ambient occlusion at road edges.
 */

import * as THREE from 'three';

/**
 * Generate a small procedural asphalt texture (speckled dark gray).
 * Returns null in environments without a canvas (for example unit tests).
 */
export function createAsphaltTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) return null;

  // Base asphalt color
  context.fillStyle = '#44464a';
  context.fillRect(0, 0, size, size);

  // Deterministic pseudo-random speckles so the texture is stable
  let seed = 1337;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };

  for (let i = 0; i < 1400; i++) {
    const x = Math.floor(random() * size);
    const y = Math.floor(random() * size);
    const shade = 52 + Math.floor(random() * 46);
    const alpha = 0.25 + random() * 0.45;
    context.fillStyle = `rgba(${shade}, ${shade + 2}, ${shade + 5}, ${alpha})`;
    const grain = 1 + Math.floor(random() * 2);
    context.fillRect(x, y, grain, grain);
  }

  // A few faint cracks / patches
  context.strokeStyle = 'rgba(28, 29, 31, 0.35)';
  context.lineWidth = 1;
  for (let i = 0; i < 6; i++) {
    context.beginPath();
    let x = random() * size;
    let y = random() * size;
    context.moveTo(x, y);
    for (let step = 0; step < 4; step++) {
      x += (random() - 0.5) * 24;
      y += (random() - 0.5) * 24;
      context.lineTo(x, y);
    }
    context.stroke();
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Dark gray, rough asphalt material.
 * Uses vertex colors for edge ambient occlusion.
 */
export function createAsphaltMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: createAsphaltTexture(),
    roughness: 0.92,
    metalness: 0.05,
    side: THREE.DoubleSide,
    vertexColors: true,
  });
}

/**
 * Unlit material for painted lane markings (vertex colors carry the paint color).
 */
export function createMarkingMaterial(): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color: 0xffffff,
    vertexColors: true,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
}

/**
 * Soft radial contact shadow texture used under the vehicle (ambient occlusion).
 */
export function createContactShadowTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) return null;

  const gradient = context.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, 'rgba(0, 0, 0, 0.6)');
  gradient.addColorStop(0.55, 'rgba(0, 0, 0, 0.3)');
  gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, size, size);

  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  return texture;
}

export function createContactShadowMaterial(): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    map: createContactShadowTexture(),
    transparent: true,
    depthWrite: false,
    opacity: 0.9,
  });
}
