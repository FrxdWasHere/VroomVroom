# VroomVroom — World Driver

A browser driving game built with Vite, TypeScript, MapLibre GL JS, and
Three.js. Drive a 3D car through a real city map (starting near the Empire
State Building in New York), follow the navigation route to the destination
marker, and switch between an immersive chase camera and an overhead 2D map.

Map tiles come from OpenFreeMap/OpenStreetMap and routing from OSRM, so the
game needs an internet connection while playing.

## Run it

Do not open `index.html` directly from File Explorer: the TypeScript module
and map assets need a local web server.

```powershell
npm install
npm run dev
```

Then open the URL printed by Vite, normally `http://localhost:5173`.

On Windows you can also double-click `launch-game.bat`, which installs
dependencies if needed and starts the dev server.

## Controls

| Input | Action |
| --- | --- |
| **W** / **↑** | Accelerate |
| **S** / **↓** | Brake, then reverse |
| **A** / **D** or **←** / **→** | Steer (steering only — the camera auto-follows the car) |
| **Scroll wheel** | Zoom: chase-camera distance in 3D drive view, map zoom in 2D map view |
| **V** or the **2D MAP / 3D DRIVE** button | Toggle between chase camera and overhead 2D map |
| **R** (or **Drive again** after arriving) | Restart the run |

In the overhead 2D map you also get the map's own controls: drag to pan
(while stationary — the map recenters on the car as it moves), scroll,
pinch, double-click, or the **+ / −** buttons to zoom. Each view remembers
its own zoom, so switching back and forth does not reset either one.
Restarting resets the chase-camera distance but keeps your 2D map zoom.

There are no touch driving controls; a keyboard is required to drive.

## Features

- **Chase camera** that smoothly auto-follows the car's position and heading
  with look-ahead, obstacle-aware pitch, and a 68° horizontal field of view
  (kept within 60–75° at any window size). Smooth scroll-wheel zoom from
  close street view to a wide area view.
- **Overhead 2D map** preserved as a separate mode (V key or button), north-up,
  with its own remembered zoom and map controls.
- **3D city**: extruded buildings scaled to driving-friendly heights, 3D road
  surfaces with lane markings generated from map data around the car, and a
  real-scale 3D vehicle with spinning/steering wheels, body lean, and brake
  lights. The car snaps to the right-hand lane and slows down off road.
- **Navigation**: OSRM route line with direction arrows, destination marker,
  turn-by-turn banner, remaining distance and ETA, route progress bar, and
  automatic re-routing if you leave the route.
- **Racing HUD**: speedometer, gear and RPM tachometer, minimap, and driving
  status (navigating / off road / reversing / destination reached).
- **Adaptive performance**: frame-time monitoring that steps down road render
  distance and shadows if FPS drops, so the game stays playable on weaker
  hardware.

## Build and test

```powershell
npm run build    # type-check + production build into dist/
npm run preview  # serve the production build locally
npm test         # unit tests (Vitest)
```

## Repository hygiene

`node_modules/`, `dist/`, and `*.tsbuildinfo` are generated files and are
covered by `.gitignore` — do not commit them. If they were committed before,
untrack them once (this keeps your local copies):

```powershell
git rm -r --cached node_modules dist
git rm --cached tsconfig.tsbuildinfo
```

Commit `package-lock.json` so installs are reproducible.

## Credits

Map data © OpenStreetMap contributors, served by OpenFreeMap. Routing by
OSRM. Rendering by MapLibre GL JS and Three.js.
