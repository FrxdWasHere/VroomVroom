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

Requires Node.js ^20.19 or >=22.12 (22 LTS recommended; Vite 7 will not
run on older Node).

```powershell
npm install
npm run dev
```

Then open the URL printed by Vite, normally `http://localhost:5173`.

On Windows you can also double-click `launch-game.bat`, which installs
dependencies if needed and starts the dev server.

## Architecture (ground-up rewrite)

Framework and base APIs kept (Vite + TypeScript + MapLibre GL + Three.js,
same module paths/exports and DOM ids); internals rewritten from scratch.
`src/main.ts` is a 5-line bootstrap; `src/app/` holds the Game orchestrator,
unified keyboard/touch/gamepad input, lane snapping and OSRM routing.
Simulation runs at a fixed 120 Hz timestep with a deterministic drive model.
Locked low chase POV (11 m behind, 3.6 m high): cursor, wheel, pinch and
A/D can never move the camera. HUD renders in both 2D and 3D modes.

## Controls

| Input | Action |
| --- | --- |
| **W** / **↑** | Accelerate |
| **S** / **↓** | Brake, then reverse |
| **A** / **D** or **←** / **→** | Steer (steering only — the camera auto-follows the car) |
| **Scroll wheel** | Map zoom in 2D map view only — in 3D drive view the chase POV is locked and the cursor/wheel cannot move it |
| **V** or the **2D MAP / 3D DRIVE** button | Toggle between chase camera and overhead 2D map |
| **R** (or **Drive again** after arriving) | Restart the run |
| **Touch buttons** (coarse pointers) | Steer / brake / gas on screen |
| **Gamepad** | Left stick steers, RT/LT throttle/brake |

In the overhead 2D map you also get the map's own controls: drag to pan,
scroll, pinch, double-click, or the **+ / −** buttons to zoom. Panning
suspends auto-follow until the car drives back near the viewed area (or you
toggle modes); your gestures are never cancelled by the follow camera.
The full racing HUD — cluster, minimap, side previews, maneuver banner,
route card and status — stays visible in both 2D and 3D modes. The 2D map remembers
its zoom across mode switches; the 3D chase framing is fixed (11 m behind,
3.6 m high, 14 m look-ahead) and no mouse drag, right-drag orbit, wheel, or
pinch can change it — only the car's position and heading move the camera.

There are no touch driving controls; a keyboard is required to drive.

## Features

- **Locked low chase camera** (11 m behind, 3.6 m high, 14 m look-ahead,
  near-horizon pitch) that smoothly auto-follows only the car's position
  and heading, with a 68° horizontal field of view (kept within 60–75° at
  any window size). The cursor cannot orbit, pitch, pan, or zoom it.
- **Overhead 2D map** preserved as a separate mode (V key or button), north-up,
  with its own remembered zoom and map controls.
- **3D city**: extruded buildings scaled to driving-friendly heights, 3D road
  surfaces with lane markings generated from map data around the car, and a
  real-scale 3D vehicle with spinning/steering wheels, body lean, and brake
  lights. The car snaps to the right-hand lane and slows down off road.
- **Navigation**: OSRM route line with direction arrows, destination marker,
  turn-by-turn banner, remaining distance and ETA, route progress bar, and
  automatic re-routing if you leave the route.
- **Racing HUD in both modes**: speedometer, gear and RPM tachometer with
  shift lights, minimap plus turn/route previews, maneuver banner, route
  card, and driving status (navigating / off road / off route / wrong way /
  reversing / rerouting / destination reached). Flat black panels, white
  tabular numerals, one lime accent — readable over the light 2D map and
  the dark 3D city alike.
- **Adaptive performance**: frame-time monitoring that steps down road render
  distance and shadows if FPS drops, so the game stays playable on weaker
  hardware.

## Build and test

```powershell
npm run build    # type-check + production build into dist/
npm run preview  # serve the production build locally
npm test         # unit tests (Vitest)
```

The build uses a relative base (`./`), so `dist/` can be deployed from a
subpath (e.g. a GitHub Pages project site) as well as a domain root. It
still needs internet at runtime for map tiles and OSRM routing.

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
