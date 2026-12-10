# drive

A 3D driving game that runs entirely in your browser – no server side backend.
Streets, houses, trees, parks and water are generated on the fly from [OpenStreetMap](https://www.openstreetmap.org) data
(loaded client-side via the Overpass API) and rendered with [three.js](https://threejs.org).
You start in the inner city of Leipzig, Germany, but you can drive anywhere on earth.

![Screenshot](docs/teaser.gif)

## Play

Once published with GitHub Pages (Settings → Pages → Deploy from branch, root folder) the game is available at
<https://haesleinhuepf.github.io/drive/>.

To run it locally, serve the folder with any static web server, e.g.

```
python3 -m http.server 8000
```

and open <http://localhost:8000>. (ES modules require http, opening `index.html` as a file does not work.)

## Controls

| Key | Action |
| --- | --- |
| `W` / `S` | accelerate / brake & reverse |
| `A` / `D` | steer left / right |
| `SHIFT` | turbo – makes the car super fast |
| `SPACE` | handbrake |
| `R` | put the car back on the nearest road |
| `P` or the *Change place* button | open the dialog to travel to any place (name, address or `lat, lon`) |
| `M` | open or close the full-screen map |

On a smartphone or tablet, drag inside the translucent circle on the left to steer and accelerate or brake.
Drag elsewhere on the driving view to look around; the camera smoothly returns to the driving view when you drive again.
To steer and accelerate by tilting the phone, tap **Tilt controls: off**, allow motion access if prompted, and hold the
phone steady in your preferred position until enabled. Tilt left or right to steer and forward or backward to
accelerate or brake; the joystick remains available as an alternative. Tap the button again to return to joystick
controls. Tilt controls need a supported sensor and a secure context (HTTPS or localhost); if unavailable or denied,
joystick controls remain available.

A place can also be given in the URL: `?lat=48.8584&lon=2.2945`.
On startup and after changing places, the camera descends from an overhead map view; driving controls become active after landing.

Collect silver €500 and gold €1,000 coins on the streets to earn money. Hitting a house or tree costs €500,
another vehicle costs €1,000, and a pedestrian costs €5,000. Your balance and recent changes appear below the speed.

## Rendering

* The world is streamed in tiles of 600 m around (and ahead of) the car; the map is unlimited.
* Level of detail: tiles close to the car are drawn in detail (window facades, sidewalks, lane markings, shadows,
  detailed trees); distant tiles use simple, cheap geometry and fade into the fog and sky.
* Other vehicles follow streets and pedestrians walk along footways and sidewalks; both are denser in built-up areas.
  Traffic includes trucks, yellow single-deck coaches, blue or red double-deck coaches, and rare yellow taxis.
* Traffic drives on the right. Lane counts come from the OSM tags `lanes`, `lanes:forward`, `lanes:backward` and `oneway`
  (roundabouts and motorways are one-way), so wide streets have several lanes per direction.
  At the end of a street, vehicles pick a connected street (preferring to go straight on, turning around only at dead ends),
  slow down for turns and stop behind vehicles ahead of them, including your car.
* Elevation: terrain height comes from the public Terrarium elevation tiles (loaded client-side). Streets, buildings and trees follow the terrain, the car pitches with the slope and slows down uphill.
* Acceleration is reduced off roads. If the car cannot move while accelerating, it is automatically moved to a nearby clear spot.
* Building heights come from OSM tags (`height`, `building:levels`), colours from `building:colour` where available.
* Buildings, trees and pedestrians are solid – the car stops when it hits them.
* Hitting another vehicle pushes both vehicles apart depending on their mass (a bus barely moves); both then slide to a stop.
  The other vehicle steers back onto its lane after a few seconds.
* Your car's brake lights light up when braking, and the turn signal blinks once you have turned more than 30° to one side.
* Complex buildings mapped as multipolygon relations (e.g. blocks with inner courtyards) are rendered with their courtyards.
* Walls use one of 27 procedural facades (e.g. old town, art nouveau, baroque, gothic, sandstone, several brick types,
  glass curtain walls, concrete panel and brutalist, balconies and loggias, timber, tiles, industrial, parking decks),
  chosen from the building type (`building=*`) and material tags (`building:material`, `building:facade:material`). The choice is derived from the building's geographic coordinates,
  so a building always looks the same.
* Buildings are solid – the car collides with them.

## Map tile cache

Tiles in a `mapdata/` folder beside `index.html` are loaded before requesting data from Overpass.

Tiles are looked up in three levels:

1. the `mapdata/` folder,
2. the browser cache (IndexedDB) – every tile downloaded from Overpass is stored there automatically,
3. the Overpass servers.

**Export browser cache** downloads all tiles in the browser cache as one `mapdata.zip`; unpack it into `mapdata/` to make them available to everyone.

The circular minimap is north-up and follows the car. Its indicator shows the current tile's source: green for `mapdata/`, blue for the browser cache, and red for OpenStreetMap via Overpass. Gray means the tile is not yet loaded. The location label shows the nearest street and the current latitude and longitude.

Both maps distinguish car roads (dark gray), tram tracks (yellow dashes), and pedestrian paths and generated sidewalks (brown dashes). Other mapped highways not used by those navigation systems are gray. The full-screen map includes a legend.

The full-screen map shows the tiles loaded so far without requesting more data. Drag to pan and use the mouse wheel to zoom; driving is paused until you press `M` again. On touch screens, double-tap the minimap to open the full-screen map, drag with one finger to pan, pinch with two fingers to zoom, and double-tap again to return to driving. Requests already in progress may finish while the map is open.

## Credits

Map data in the [mapdata](mapdata) folder © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors licensed [ODBL](https://opendatacommons.org/licenses/odbl/), geocoding by Nominatim,
rendering by [three.js](https://threejs.org) (MIT, bundled in `vendor/`). Elevation Terrain Tiles is downloaded from https://registry.opendata.aws/terrain-tiles.


## Contributing

Contributions are welcome! Please feel free to submit a Pull Request. Note: Large parts of the code in this repository were vibe-coded using GitHub Copilot and Claude's Plugin in Visual Studio Code. When modifying code here, consider using a similar tool.

