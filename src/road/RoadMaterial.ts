/**
 * RoadMaterial - Three.js materials for the 3D roads and lane markings.
 *
 * Asphalt is a dark, rough, procedurally speckled surface; markings are
 * unlit vertex-colored paint. The procedural textures are generated once and
 * shared: the manager and the standalone geometry generator each build their
 * own materials, and regenerating a 256px canvas (with toroidal wrap draws)
 * per material was pure startup waste.
 */

import * as THREE from 'three';

/** Deterministic PRNG so the asphalt looks identical on every load. */
function seededRandom(seed: number): () => number {
  let state = seed % 2147483647;
  if (state <= 0) state += 2147483646;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

type Painter = (context: CanvasRenderingContext2D, size: number) => void;

/**
 * Run a painter at all 9 toroidal offsets so anything clipped at an edge
 * reappears on the opposite edge and the texture tiles seamlessly under
 * RepeatWrapping (road UVs repeat every 6m).
 */
function paintToroidal(
  context: CanvasRenderingContext2D,
  size: number,
  paint: (offsetX: number, offsetY: number) => void,
): void {
  for (const offsetX of [-size, 0, size]) {
    for (const offsetY of [-size, 0, size]) {
      paint(offsetX, offsetY);
    }
  }
}

function makeCanvasTexture(size: number, paint: Painter): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) return null;
  paint(context, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  return texture;
}

let cachedAsphaltTexture: THREE.CanvasTexture | undefined;

/**
 * Procedural asphalt texture: dark gray base, broad tonal patches, two
 * scales of aggregate speckle, and a few faint cracks. Tileable.
 * Returns null in environments without a canvas (for example unit tests).
 * The same texture instance is shared between calls; disposing it only
 * releases the GPU copy, Three.js re-uploads it on next use.
 */
export function createAsphaltTexture(): THREE.CanvasTexture | null {
  if (cachedAsphaltTexture) return cachedAsphaltTexture;
  const random = seededRandom(1337);
  const texture = makeCanvasTexture(256, (context, size) => {
    context.fillStyle = '#43454a';
    context.fillRect(0, 0, size, size);

    // Broad tonal patches (patched / weathered asphalt) under the speckle.
    for (let i = 0; i < 26; i++) {
      const x = random() * size;
      const y = random() * size;
      const radius = 24 + random() * 64;
      const shade = 56 + Math.floor(random() * 26);
      const alpha = 0.05 + random() * 0.1;
      paintToroidal(context, size, (offsetX, offsetY) => {
        const gradient = context.createRadialGradient(
          x + offsetX, y + offsetY, 0,
          x + offsetX, y + offsetY, radius,
        );
        gradient.addColorStop(0, `rgba(${shade}, ${shade + 2}, ${shade + 5}, ${alpha})`);
        gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');
        context.fillStyle = gradient;
        context.fillRect(x + offsetX - radius, y + offsetY - radius, radius * 2, radius * 2);
      });
    }

    // Aggregate speckle, coarse then fine. Each mark is drawn at all 9
    // toroidal offsets so the tile wraps seamlessly.
    const speckle = (count: number, maxGrain: number, light: boolean): void => {
      for (let i = 0; i < count; i++) {
        const x = Math.floor(random() * size);
        const y = Math.floor(random() * size);
        const shade = light ? 92 + Math.floor(random() * 70) : 34 + Math.floor(random() * 34);
        const alpha = 0.2 + random() * 0.5;
        const grain = 1 + Math.floor(random() * maxGrain);
        context.fillStyle = `rgba(${shade}, ${shade + 2}, ${shade + 5}, ${alpha})`;
        paintToroidal(context, size, (offsetX, offsetY) => {
          context.fillRect(x + offsetX, y + offsetY, grain, grain);
        });
      }
    };
    speckle(2600, 3, false);
    speckle(1800, 2, true);
    speckle(5200, 1, false);

    // A few faint cracks, also wrapped toroidally.
    context.strokeStyle = 'rgba(26, 27, 29, 0.4)';
    context.lineWidth = 1;
    for (let i = 0; i < 9; i++) {
      const points: [number, number][] = [];
      let x = random() * size;
      let y = random() * size;
      points.push([x, y]);
      for (let step = 0; step < 5; step++) {
        x += (random() - 0.5) * 30;
        y += (random() - 0.5) * 30;
        points.push([x, y]);
      }
      paintToroidal(context, size, (offsetX, offsetY) => {
        context.beginPath();
        context.moveTo(points[0][0] + offsetX, points[0][1] + offsetY);
        for (let p = 1; p < points.length; p++) {
          context.lineTo(points[p][0] + offsetX, points[p][1] + offsetY);
        }
        context.stroke();
      });
    }
  });
  if (texture) {
    // Only cache success: a no-canvas call must not pin null forever.
    cachedAsphaltTexture = texture;
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.colorSpace = THREE.SRGBColorSpace;
    // Roads are viewed at a grazing angle from the chase camera; anisotropy
    // is what keeps the asphalt from smearing into mush down the street.
    // Three.js clamps this to the GPU maximum.
    texture.anisotropy = 8;
  }
  return texture;
}

/**
 * Dark gray, rough asphalt material.
 * Uses vertex colors for edge ambient occlusion / gutter darkening.
 */
export function createAsphaltMaterial(): THREE.MeshStandardMaterial {
  const texture = createAsphaltTexture();
  // Reuse the speckle as bump data so light catches aggregate unevenly.
  // A clone because bump data must be linear, not sRGB like the color map;
  // the image itself is shared. (Not a roughnessMap: roughness multiplies
  // the texel, and dark asphalt texels would make the road glossy.)
  const dataTexture = texture ? texture.clone() : null;
  if (dataTexture) {
    dataTexture.colorSpace = THREE.NoColorSpace;
    dataTexture.needsUpdate = true;
  }
  return new THREE.MeshStandardMaterial({
    // With a texture, white lets the dark-gray asphalt texels show as-is.
    // Without one (no canvas: tests/SSR) fall back to dark gray instead of
    // rendering white roads.
    color: texture ? 0xffffff : 0x3a3a3a,
    map: texture,
    bumpMap: dataTexture,
    bumpScale: 0.12,
    roughness: 0.95,
    metalness: 0,
    side: THREE.FrontSide, // winding is verified outward/up
    vertexColors: true,
  });
}

/**
 * Unlit material for painted lane markings (vertex colors carry the paint
 * color). Opaque with depth writes on purpose: translucent paint sorted
 * badly where markings overlap at junctions and let lower roads' paint
 * ghost through crossing slabs. Separation from the asphalt comes from the
 * marking height plus a polygon offset, not from transparency.
 */
export function createMarkingMaterial(): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color: 0xffffff,
    vertexColors: true,
    // DoubleSide: paint strips on the inside of a sharp bend can fold a
    // triangle; culling it would leave a hole in the line.
    side: THREE.DoubleSide,
    transparent: false,
    opacity: 1,
    depthWrite: true,
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
}

let cachedContactShadowTexture: THREE.CanvasTexture | undefined;

/**
 * Soft radial contact shadow texture used under the vehicle (ambient
 * occlusion). Shared between calls like the asphalt texture.
 */
export function createContactShadowTexture(): THREE.CanvasTexture | null {
  if (cachedContactShadowTexture) return cachedContactShadowTexture;
  const texture = makeCanvasTexture(128, (context, size) => {
    const gradient = context.createRadialGradient(
      size / 2, size / 2, 2,
      size / 2, size / 2, size / 2,
    );
    // Smooth multi-stop falloff: a two-stop gradient bands visibly on the
    // flat asphalt.
    gradient.addColorStop(0, 'rgba(0, 0, 0, 0.62)');
    gradient.addColorStop(0.45, 'rgba(0, 0, 0, 0.42)');
    gradient.addColorStop(0.72, 'rgba(0, 0, 0, 0.18)');
    gradient.addColorStop(0.9, 'rgba(0, 0, 0, 0.05)');
    gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, size, size);
  });
  if (texture) cachedContactShadowTexture = texture;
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
