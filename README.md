# sonolus-next-rush-preview

A web chart player that runs compiled Sonolus Watch engines and LevelData in Rust and WebAssembly. The supplied engine defines how notes, slides, stages, and timing behave. The player supports Watch mode for chart autoplay and requires WebAssembly and a WebGL or Canvas 2D context.

## Play local charts

Download `sonolus-next-rush-preview.html` from [Releases](https://github.com/UntitledCharts/sonolus-next-rush-preview/releases) and open it in a current browser. This single file includes the Next Rush Watch engine, a basic skin, the worker and the WebAssembly runtime. It runs offline without a local server. You can also serve the same file as a static page. Some mobile file viewers block scripts, so open the hosted page in a browser if the downloaded file cannot run.

Choose a LevelData file (plain JSON or gzip, including `.nsld`), optionally add music and a matching replay, then select **Open preview** and press **Play**. **Change files** pauses playback and keeps the selections. **Reset** clears them. Under **Additional resources and custom engine**, and its **Individual files** section, you can supply a skin or particles with their textures, effects with their audio, a background, a music video, or another Watch engine with its configuration and optional ROM. Use the matching resource files for the intended appearance and sound. You can also choose Sonolus collection packages (`.scp`) under **Engine**, **Skin**, **Background**, **Particles** and **Sound effects (.scp)**. An engine package supplies the engine's Watch data, configuration and ROM, along with its own skin, background, effect and particles when the package contains their files. A skin, background, particle or sound effect package replaces the engine's own. If a package holds several items of that kind, pick one from the list that appears. Individually selected files take precedence over packages. The **×** beside a selected file removes it without resetting the other files. Playback reads the files locally.

The desktop downloads run the same player inside Electron. Extract the entire archive before opening the app.

| System | Archive suffix | Open |
| --- | --- | --- |
| Windows x64 | `-win32-x64.zip` | `sonolus-next-rush-preview.exe` |
| macOS Apple silicon | `-darwin-arm64.zip` | `sonolus-next-rush-preview.app` |
| macOS Intel | `-darwin-x64.zip` | `sonolus-next-rush-preview.app` |
| Linux x64 | `-linux-x64.tar.gz` | `sonolus-next-rush-preview` |

These builds have no publisher signature or Apple notarization. Your operating system may restrict them. The standalone HTML works independently of Electron.

## Embed the player

Download the npm tarball from the [latest release](https://github.com/UntitledCharts/sonolus-next-rush-preview/releases/latest) and install it using the downloaded file's path.

```sh
npm install ./path/to/downloaded-package.tgz
```

Mount the player in the browser. In Next.js, call `mountWatchPreview()` in a Client Component effect and call `dispose()` when it unmounts.

```html
<div id="chart-preview" style="width:100%;height:300px"></div>
```

```js
import { mountWatchPreview } from "@untitledcharts/sonolus-next-rush-preview"

const source = {
    watch: "/sonolus/EngineWatchData",
    configuration: "/sonolus/EngineConfiguration",
    rom: "/sonolus/EngineRom",
    level: "/sonolus/LevelData",
    skin: { data: "/sonolus/SkinData", texture: "/sonolus/SkinTexture" },
    particle: { data: "/sonolus/ParticleData", texture: "/sonolus/ParticleTexture" },
    effect: { data: "/sonolus/EffectData", audio: "/sonolus/EffectAudio" },
    background: {
        image: "/sonolus/BackgroundImage",
        data: "/sonolus/BackgroundData",
        configuration: "/sonolus/BackgroundConfiguration",
    },
    bgm: "/sonolus/LevelBgm",
}

const preview = await mountWatchPreview(document.querySelector("#chart-preview"), source)
```

The `sonolus-next-rush-engine` npm package exports the engine files by the names shown above. The player accepts plain JSON and Sonolus gzip-compressed JSON. `EngineRom` contains little-endian 32-bit floats, and `EffectAudio` is a Sonolus ZIP archive.

Pass a Sonolus background's image, data, and configuration as shown above. Data sets the image aspect ratio, fit, scale, and fill color. Configuration sets the blur and overlay color. The data and configuration are optional and accept plain or gzip-compressed JSON. The player fits the image to the aspect ratio of the engine’s background quad and updates the layout when that shape changes. To use a standalone image, pass its URL directly as `background`. The player crops it to cover the engine’s background area.

The engine lays out the stage for the canvas’s aspect ratio when the player loads. Later size changes scale that layout to fit the canvas, with black bars where the aspect ratios differ. Pass `relayout: true` to `WatchPreview.create()` or `mountWatchPreview()` to lay the stage out again once the canvas has held a new aspect ratio for a moment, such as after a phone turns. The player ignores zero-sized canvases while hidden. Playback pauses during recalculation and resumes at the same point unless you pause it. If you press Play during a recalculation, playback starts when it finishes. Wait for recalculation to finish before changing engine settings.

Playback and the seek range start at −2 seconds. Times are in level time, as in Sonolus, where the `#SPEED` option scales every BPM, so a level at speed 2 takes half as long. The player applies LevelData’s `bgmOffset` in seconds during playback and seeking. At time `t`, the BGM plays from `t × speed + bgmOffset` at that speed. A negative BGM position delays playback until it reaches zero. The preview ends after both the BGM and chart have finished. Chart playback ends one second after its last note in autoplay and uses the recorded duration in replay mode. Set `source.runtime.duration` to use a fixed length instead. When converting an USC chart, `uscToLevelData()` carries the chart’s `offset` into `bgmOffset`.

The player checks for SIMD, WebAssembly GC and typed tail calls before loading the modern browser build. The JIT keeps the engine's callbacks in a GC-managed array and dispatches them through one function table slot. Browsers without these features use the portable build. If you supply `source.wasm` or `source.wasmThreads`, the player uses your file for that build.

For charts that need a larger address space, set `source.runtime.memory64` to `true`. This experimental build uses 64-bit pointers and the interpreter. It supports separate workers but skips shared threads and the 32-bit JIT. If the browser cannot compile the module, the player tries a 32-bit build. Browser memory limits still apply.

Once a chart loads, the runtime compiles the engine's Watch callbacks to WebAssembly in the background and switches to the compiled code when it is ready. Until then, and for any callback it cannot compile, the interpreter runs them. Compiled callbacks give the same frames, step counts, and errors as the interpreter, and dense charts play several times faster. Set `source.runtime.jit` to `false` to always use the interpreter.

Set `source.runtime.parallel` to share each frame's parallel updates between several workers, which plays dense charts faster on devices with cores to spare. It is off by default.
- A number sets how many workers share the work, the engine's own worker included, up to 8. Your server can choose it per device, for example from a user agent hint or a saved setting.
- `true` picks the count from the device: half its cores, up to 4. Devices that report less than 4 GB of memory get 1, and less than 8 GB at most 2, since every worker holds the whole chart.

How the workers share the work depends on whether the page is cross-origin isolated, that is, served with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` or `credentialless`:

- **Isolated pages: threads.** The engine's worker runs `sonolus_next_rush_preview.modern.threads.wasm` or `sonolus_next_rush_preview.threads.wasm`, a build of the runtime on memory its threads share. The other workers run as threads on that memory. Each frame, the engine's worker and the threads take chunks of the parallel updates until none are left. The chart is loaded once, so loading takes no longer and memory hardly grows. Set `source.wasmThreads` if you host that file elsewhere. The page's module and worker scripts must be served so that an isolated page may load them, for example from the same origin.
- **Other pages: copies.** Each worker reads the chart, works out each frame in full, and runs its share of the parallel updates. The workers then exchange what their share changed by message, so no headers or `SharedArrayBuffer` are needed. In exchange, every worker holds the whole chart, the first frame waits until every worker has read it, and the work outside the parallel updates is repeated in every worker.

Either way, frames come out the same as from a single worker. Only particle and looped sound handle numbers can differ, and random numbers drawn in parallel updates. If the workers cannot start, as in browsers without nested workers, or one fails later, the engine's worker runs every update itself. On an isolated page where threads cannot start, the copies take over. `preview.parallel` reports how the parallel updates run, as `{ mode, workers }`, where `mode` is `"off"`, `"workers"`, or `"threads"`.

To take an engine, skin, background, effect or particles from a Sonolus collection package (`.scp`), read it with `readCollection()`. `collection.items` lists the package's items by kind. Leave out the name when the package holds one item of that kind.

```js
import { readCollection } from "@untitledcharts/sonolus-next-rush-preview"

const collection = await readCollection(scpFile)
const engine = await collection.engine()
const skin = await collection.skin("my-skin")
const preview = await mountWatchPreview(container, { ...engine, skin, level: levelData })
```

`engine()` returns the engine's Watch data, configuration and ROM, with its skin, background, effect and particles where the package contains their files. Compressed entries need `DecompressionStream`.

Set `source.replay` to a Sonolus ReplayData resource or a collection package (`.scp`) to play the recorded gameplay. Use the matching Watch engine and LevelData. For a collection, supply the same LevelData as the replay's level. If the collection contains multiple replays, select one by its item name with `replay: { data: collectionFile, name: "replay-item-name" }`. A collection supplies its recorded engine options. With standalone ReplayData, you can supply those options as `replay: { data: replayData, configuration: replayConfiguration }`. A replay with recorded options plays with them, and its engine settings are locked, until the viewer chooses to override them (see [Replay settings](#replay-settings)). A replay always plays at its recorded speed, because its recorded times only line up at that speed.

Use `WatchPreview.create(canvas, source)` to connect your own controls. The player provides `play()`, `pause()`, and `seek(seconds)` and emits `timeupdate`, `seeked`, and `ended` events. `seek()` returns a promise that resolves once the frame at the new time is drawn, when `seeked` fires. Set engine options by name in `source.runtime.options`.

### Loading in a worker

The engine runs in a module worker, so loading a large chart does not block the page. WebGL and audio stay on the page. Pass `onProgress` to `WatchPreview.create(canvas, source, options)` or `mountWatchPreview(container, source, options)` to receive load progress from 0 to 1. Progress reaches 1 when the first frame is drawn.

The player starts the worker from `worker.js` next to `index.js`. If your bundler moves or renames that file, create the worker yourself from the `@untitledcharts/sonolus-next-rush-preview/worker` export and pass it as `worker`. Pass a new worker for each player. On `dispose()`, the player keeps a healthy worker for a minute instead of stopping it. The next player then uses that worker and stops the one it was given. The kept worker has already read the engine, so a chart with the same engine loads without reading it again. Pass `reuseEngine: false` to stop the worker on `dispose()` and always start from a new one. With `worker: false`, the WebAssembly instance is kept the same way. If the browser cannot start the worker or send it a WebAssembly module, the player can initialize on the calling thread with the downloaded chart. Pass `worker: false` to select this path directly. The player tries WebGL 2, WebGL 1, then Canvas 2D. Pass `{ renderer: "canvas2d" }` to use the Canvas 2D renderer directly. Canvas 2D uses the same Watch frames and approximates warped textures with triangles. It can be slower on dense charts. Very old WebGL GPUs without high-precision fragment shaders also use simpler texture interpolation. The player can decode textures with a regular image element if `createImageBitmap()` is unavailable. On phones with 3× screens, `maxPixelRatio: 2` draws far fewer pixels with little visible difference. By default the player draws at the screen's own pixel ratio.

During playback in a worker, the player asks for the next frame while it draws the current one, so working out a frame and drawing it overlap.

### Drawing in the worker

`mountWatchPreview()` hands its canvas to the engine's worker with `OffscreenCanvas` where the browser supports it. The worker then draws every frame itself, so a busy page, scrolling or other scripts do not hold up playback. The page then cannot read the canvas's pixels, and the worker draws video exports and returns each picture to the page for encoding. Where the browser cannot draw in a worker, the player draws on the page as before:

- older browsers without `OffscreenCanvas`, `transferControlToOffscreen()` or WebGL in workers
- browsers that decode textures as regular images rather than bitmaps
- `worker: false`

Pass `offscreen: false` to always draw on the page. `WatchPreview.create()` draws on the page unless you pass `offscreen: true`, because a canvas can be handed to a worker only once, and your page may reuse its canvas for another player.

`antialias: false` turns off WebGL multisampling, which costs phones with dense screens memory and fill rate for little visible difference. It defaults to `true`.

The WebGL renderer maps a sprite's texture with a full inverse only where the sprite's shape needs one. Parallelograms take interpolated coordinates, and quads with parallel top and bottom edges, such as lanes and notes in perspective, skip the square root. Tap indicators are drawn into a layer that only covers them, so a phone uploads a small texture each frame instead of one the size of the screen.

### Customize playback controls

Style the built-in controls with CSS `::part()`. The available parts are `player`, `canvas`, `controls`, `play-toggle`, `timeline`, `time-display`, `time-input`, `seek-indicator`, and `fps-counter`. Tap the time display to type a time to jump to, as `m:ss` or in seconds.

While the player has focus, **←** and **→** jump back and forward 5 seconds, including on the timeline. Other sliders and fields keep their own arrow keys. On a touch screen, double-tap the left or right half of the picture to do the same. Taps on that side right after a double tap keep jumping, and `::part(seek-indicator)` shows the total jump on that side.

```css
.sonolus-next-rush-preview::part(timeline) {
    accent-color: #f46c91;
}
```

**FPS counter** at the top of **Settings** shows the playback frame rate in the bottom left corner of the picture while the chart plays, styled by `::part(fps-counter)`. It never shows in exported videos, and the choice is remembered in this browser. Sites with their own controls can read `preview.frameRate`, the frames drawn per second over the last second of playback, or 0 while paused.

To build your own controls, mount with `mountWatchPreview(container, source, { controls: false })`. Connect your controls to the returned player's `play()`, `pause()`, and `seek(seconds)` methods and read `currentTime`, `duration`, and `paused` to update their state.

### Engine settings

Open **Settings** in the built-in playback controls to edit the engine's sliders, toggles, and select options. The controls come from `EngineConfiguration`. The panel lists options from the supplied engine. An option is disabled when the compiled Watch program can be shown to skip it and the player has no use for it. Indirect or unknown option reads stay enabled.

- **Music volume** and **Sound effect volume** change the mix immediately. Set `preview.bgmVolume` and `preview.sfxVolume` from `0` to `1`, or pass those values as initial mount options. `volumechange` fires when either volume changes.
- **Speed** plays the level faster or slower the way Sonolus does. It scales the chart's BPMs and the BGM rate, while notes keep approaching at the engine's **Note speed** and effects keep their own pace. Changing it keeps the current point in the chart. A replay always plays at the speed it was recorded at.
- **Haptic** sends a short vibration for notes with Watch judgment timings on browsers that provide the Vibration API. It can work without sound effects. **Vibration Mode** in Next RUSH uses Play judgments such as Miss and Good.
- **Apply** updates haptics immediately because the web player handles them. Changes that affect the Watch runtime briefly pause playback while it recalculates the chart, then resume at the current position with the loaded resources. The player keeps the last two calculated states, so going back to settings used just before is immediate. This includes turning a replay's override off again, or the screen shape a video export switches back to.

The controls follow the nearest HTML `lang` attribute, including changes while mounted. Built-in translations are available in English, Korean, Japanese, Vietnamese, French, and Russian. Localized engine text falls back to English. Pass `{ locale: "ko" }` to set the language explicitly.

Use `source.runtime.options` for initial overrides. A custom settings UI can read `preview.engineOptions`, `preview.optionCategories`, `preview.getOptions()`, and `preview.isOptionAvailable(name)`. Call `await preview.setOptions({ "#NOTE_SPEED": 7 })` to apply changes by engine option name. The player emits `optionschange` after applying the settings. To show option titles, values, and category names the way the built-in panel does, pass them to `translateEngineText(text, language)`, which reads Sonolus `##LOCALIZE:` text and names standard options. Pass `{ settings: false }` to `mountWatchPreview()` to hide the built-in panel.

Style the settings UI with `::part(settings-toggle)`, `::part(settings-panel)`, `::part(settings-group)`, `::part(settings-heading)`, `::part(settings-row)`, `::part(settings-unavailable)`, `::part(settings-label)`, `::part(settings-input)`, `::part(settings-slider)`, `::part(settings-checkbox)`, `::part(settings-select)`, `::part(settings-color)`, `::part(settings-value)`, `::part(settings-apply)`, `::part(settings-actions)`, and `::part(settings-error)`. The **Apply** button appears once an engine setting differs from the applied value, in `::part(settings-actions)`, a bar pinned to the bottom of the panel, so it stays in view however far the panel is scrolled. The volume sliders also expose `::part(bgm-volume)` and `::part(sfx-volume)`, and the tap indicator group exposes `::part(tap-indicators)`. The FPS counter's row and checkbox are `::part(fps-counter-row)` and `::part(fps-counter-toggle)`.

```css
.sonolus-next-rush-preview::part(settings-panel) { background: #262642; }
.sonolus-next-rush-preview::part(bgm-volume) { accent-color: #f46c91; }
```

Tap the number beside a slider to type a value instead of dragging. **Enter** or leaving the field sets it, rounded to the slider's step and range, and **Escape** cancels. The field is `::part(settings-value-input)`.

#### Watch and replay options

Engine options appear in both modes by default. Pass `optionModes` to `WatchPreview.create()` or `mountWatchPreview()` to restrict individual options, for example `{ optionModes: { "My Option": "replay" } }`. A custom panel can call `preview.isOptionShown(name)` or read `preview.optionMode(name)`, which returns `"watch"`, `"replay"`, or `"both"`.

For Next RUSH, pass `optionModes: defaultOptionModes` to show **Auto SFX** and **Vibration Mode** only in replays and **Auto Judgment Display** only in Watch mode.

#### Replay settings

A replay with recorded options plays with them, and the panel shows them with its engine settings disabled. To watch the replay with the viewer's own Watch settings instead, turn on **Use my settings** in the panel, or call `await preview.setOverrideReplayOptions(true)`. The replay then uses the options the viewer set for Watch, except the recorded speed. The recorded options are never copied into the viewer's settings, so turning the override off goes back to the recorded options, and saving the viewer's settings never stores a replay's options.

The viewer's choice is remembered in this browser (`localStorage`), so replays opened later start with the override on or off as they last chose. Pass `overrideReplayOptions` to decide it for a player yourself. To keep the choice in your own user settings instead, pass `rememberReplayOverride: false`, then read `preview.overrideReplayOptions` after `optionschange` and pass it back as `overrideReplayOptions`. `getReplayOverridePreference()` and `setReplayOverridePreference(enabled)` read and change the remembered choice.

The panel describes the option as: *Watch replays with your own settings instead of the ones recorded in them. The replay keeps its recorded speed, and this choice is remembered for other replays.*

| API | Description |
| --- | --- |
| `preview.getOptions()` | The options the chart plays with now. In a locked replay, these are the recorded options. |
| `preview.getWatchOptions()` | The viewer's own Watch options. `setOptions()` changes these, and a replay never writes to them. Save these as the viewer's settings. |
| `preview.getRecordedOptions()` | The replay's recorded options, or `null`. |
| `preview.isReplay` | Whether a replay is playing. |
| `preview.optionsLocked` | `true` while a replay plays with its recorded options. `setOptions()` then stores the values and applies them once the override is on. |
| `preview.overrideReplayOptions`, `preview.setOverrideReplayOptions(enabled)` | Read or change the override. `optionschange` fires after a change. |

The override checkbox is `::part(settings-override-toggle)` inside `::part(replay-options)`.

#### Theme variables

Sites can restyle the built-in UI with CSS custom properties on the container or any ancestor. Each one defaults to the built-in look, so a site that sets none looks exactly as before. Existing `::part()` rules still take precedence.

| Variable | Used for | Default |
| --- | --- | --- |
| `--sonolus-preview-accent` | Sliders, progress, links | `#93abff` |
| `--sonolus-preview-color` | Text | `#e8eaf0` |
| `--sonolus-preview-background` | Player background | `#12141b` |
| `--sonolus-preview-controls-background` | Controls bar | `transparent` |
| `--sonolus-preview-panel-background` | Settings and export panels | `#171a22` |
| `--sonolus-preview-summary-background`, `--sonolus-preview-button-background`, `--sonolus-preview-button-color`, `--sonolus-preview-input-background` | Buttons and fields | built-in colors |
| `--sonolus-preview-border`, `--sonolus-preview-radius`, `--sonolus-preview-panel-radius` | Borders and corners | `#525c72`, `4px`, `6px` |
| `--sonolus-preview-font`, `--sonolus-preview-gap`, `--sonolus-preview-controls-padding`, `--sonolus-preview-error`, `--sonolus-preview-color-scheme` | Font, spacing, error text, form control scheme | built-in values |

```css
.my-site .sonolus-next-rush-preview {
    --sonolus-preview-accent: var(--site-primary);
    --sonolus-preview-panel-background: var(--site-surface);
}
```

### Export video

`await preview.exportVideo({ height: 1080 })` renders the whole chart with the current settings into an MP4 file at 16:9 and resolves with `{ blob, width, height, fps, codec, audio }`. Every exported video carries a small "Rendered by UntitledCharts" watermark in its bottom left corner. Pass `watermarkLines` to add up to two lines of your own under it, in the same style. Line breaks in a line become spaces, and text wider than half the video is cut short with "...". Choose `height` from 480 to 2160 (`exportHeights` lists 480, 720, 1080, 1440, and 2160), and `fps` of 30 or 60. The defaults are 1080p at 60 fps. The export uses WebCodecs with the device's hardware encoder where it has one, trying H.264, HEVC, VP9, then AV1. It mixes the music and sound effects offline at 48 kHz in AAC or Opus. Where WebCodecs cannot encode audio, as in Safari before 26, the export loads ffmpeg.wasm once it starts and encodes AAC with it. By default that is `@ffmpeg/core` 0.12.10 from jsDelivr, about 32 MB. Pass `ffmpeg: { core, wasm }` with the URLs of its `dist/esm/ffmpeg-core.js` and `ffmpeg-core.wasm` to host it yourself, or `ffmpeg: false` to export those videos without sound. `@ffmpeg/core` is GPL-licensed and is not part of this package. Frames are drawn on the player's own canvas and encoded as they are drawn, so memory stays low on phones even for 4K. The runtime works out the next frame while the current one is encoded.

Playback pauses during the export, and the player returns to its position and size afterwards. Pass `onProgress` to follow progress from 0 to 1, and an `AbortSignal` as `signal`, or call `preview.cancelExport()`, to stop. The promise then rejects with an `AbortError`. `exportstart` and `exportend` fire around it, and `preview.isExporting` is true in between. `exportSupported()` tells you whether the browser can export. `audio: false` leaves out the sound track, and `bitrate` sets the video bit rate.

`mountWatchPreview(container, source, { exportVideo: true })` adds an export button with a resolution and frame rate picker, progress, cancel, and download link. It is off by default so existing layouts do not change. Its parts are `export-toggle`, `export-panel`, `export-resolution`, `export-fps`, `export-progress`, `export-status`, `export-start`, `export-cancel`, and `export-download`. When an export finishes, the player dispatches `videoexport` with the result as its `detail`.

### Music video

Pass `mv: { video, offset }` in the source, or call `await preview.setMv({ video, offset })` at any time, to show a music video in place of the background. `video` is any resource source, such as a URL or a `File` the viewer picked. The video follows the music: at time `t` it shows the picture `t × speed + bgmOffset − offset` seconds into it, at the level speed, so `offset` is the point in the music where the video starts and defaults to 0. Its sound is never played. The picture covers the engine's background area without the background's blur or overlay, and it is pure black wherever the video has no picture, such as before the music reaches it and after it ends. `preview.setMv(null)` shows the background again, and `preview.hasMv` tells whether a music video is shown.

During playback, any video the browser can play works. Video exports decode it frame by frame with WebCodecs, so the exported picture matches the chart exactly. Exports read MP4 and MOV files, fragmented or not, and WebM and Matroska files, in H.264, HEVC, VP8, VP9, or AV1 where the browser can decode them.

### Frame events

The `frame` event's `detail` reads the draws, particles, audio, and touches of the drawn frame. The runtime sends frames as packed float32 data, and these fields are built only when read, so the event costs nothing unless a listener uses it. Call `detail.toJSON()` for a plain copy to keep or send elsewhere.

### Tap indicators

A replay shows the player's recorded touches. By default they look the way they do in the Sonolus app: a ring at each finger, with a line back to the previous recorded position. `preview.hasTouches` tells you whether the replay recorded any touches. For replays with touches, the built-in settings panel has a **Tap indicators** group, and these settings apply immediately.

Read the current settings from `preview.tapIndicators`. To change some of them, call `await preview.setTapIndicators({ skin: "glow", trail: 0.3 })`. The player emits `tapindicatorschange` after each change. To start with your own settings, pass `tapIndicators` to `WatchPreview.create()` or `mountWatchPreview()`. `defaultTapIndicators` contains the Sonolus defaults, and `tapIndicatorChoices` lists the values each choice setting accepts.

| Setting | Values | Default |
| --- | --- | --- |
| `enabled` | `true` or `false` | `true` |
| `skin` | `sonolus`, `thin` (thin ring with a soft shadow), `glow` (glowing ring added as light), `filled` (translucent disc), `dot` (small dot), `solid` (opaque disc that hides the trail under it) | `sonolus` |
| `size` | Scale of the ring and trail, from `0.1` to `4` | `1` |
| `opacity` | `0` to `1` | `0.5` |
| `color`, `outline` | `#rrggbb` | `#ffffff`, `#000000` |
| `motion` | `recorded` jumps between recorded positions as Sonolus does. `smooth` interpolates between them. | `recorded` |
| `trail` | Seconds of movement drawn behind the finger, up to `10`. `0` draws only the last recorded step. | `0` |
| `trailStyle` | `even`, `taper`, `fade`, `taperFade`, or `off` | `even` |
| `release` | What the indicator does for 0.2 seconds after the finger lifts: `none`, `fade`, `shrink`, or `expand` | `none` |

#### Replay coordinates

The player keeps recorded positions in stage units. The origin is the centre, positive x points right and positive y points up. One unit is half the stage height. The visible x range is `−preview.stageAspect` to `preview.stageAspect`. The recorded play area's width divided by its height is `preview.recordedAspect`, or `null` without recorded touches.

Pass `touchTransform` at creation or call `await preview.setTouchTransform(matrix)` to move indicators and trails immediately, even while paused. The six finite numbers `[a, b, c, d, e, f]` follow DOMMatrix order. They map a point to `(a*x + c*y + e, b*x + d*y + f)`. Ring sizes, colours and the coordinates in `frame.detail.touches` stay unchanged. Read the current matrix from `preview.touchTransform`.

```js
await preview.setTouchTransform([-1, 0, 0, 1, 0, 0]) // Mirror horizontally
await preview.setTouchTransform([0, 1, -1, 0, 0, 0]) // Rotate 90° counterclockwise
await preview.setTouchTransform(null) // Restore recorded positions
```

For a layout that depends on engine options or aspect ratio, pass a `touchLayout` function. It receives `recordedAspect`, `aspect`, `recordedOptions`, `options` and `levelArchetypes`, and returns a matrix or `null`. The player calls it when loading recorded touches, changing options, laying out the stage and exporting at another aspect ratio. A fixed `touchTransform`, including `null`, takes precedence. Calling `setTouchTransform` replaces the function.

To keep the previous Next RUSH behaviour, opt into both helpers. The desktop and standalone HTML players use these settings for the bundled engine.

```js
import { defaultOptionModes, mountWatchPreview, nextRushTouchTransform } from "@untitledcharts/sonolus-next-rush-preview"

const preview = await mountWatchPreview(container, source, {
    optionModes: defaultOptionModes,
    touchLayout: nextRushTouchTransform,
    relayout: true,
})
```

`nextRushTouchTransform` fits a locked stage or a chart with stage transforms to 16:9. Otherwise it stretches the horizontal coordinates to the stage width. It flips x when the recorded and current mirror settings differ.

### Resource sources

Each engine file, chart, texture, particle file, and audio resource can come from a different source. Pass a relative path, public HTTPS URL, presigned GET URL, `URL`, `Request`, `Response`, `Blob`, `ArrayBuffer`, or `Uint8Array`. A function can supply any of these when the player loads the resource. Use a fresh `Response` for each load, since the player consumes its body.

The following configuration mixes a public R2 URL with a private S3 texture. The endpoint should authenticate the viewer and return a fresh GET URL signed on the server.

```js
await mountWatchPreview(document.querySelector("#chart-preview"), {
    ...source,
    watch: "https://assets.example.com/next-rush/EngineWatchData",
    skin: {
        data: source.skin.data,
        texture: async () => {
            const response = await fetch("/api/preview/skin-texture-url")
            if (!response.ok) throw new Error("Could not get the skin texture URL")
            const { url } = await response.json()
            return url
        },
    },
})
```

For an authenticated resource endpoint, pass a `Request` with the headers or credentials it expects. If the resource is served from another origin, such as an R2 or S3 bucket, enable CORS for the page origin and any request headers you send. Use the HTTPS URL returned by the signer for private objects. [Cloudflare R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/) · [Amazon S3 CORS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/cors.html)

## UntitledCharts SvelteKit frontend

In [unch-frontend](https://github.com/UntitledCharts/unch-frontend), install the downloaded npm tarball with `bun add ./path/to/downloaded-package.tgz`. Add a component such as `src/lib/WatchPreview.svelte` and pass it the chart’s `source` object. Vite builds the worker from the `?worker` import.

```svelte
<script lang="ts">
    import { onMount } from "svelte"
    import { mountWatchPreview, type PreviewSource, type WatchPreview } from "@untitledcharts/sonolus-next-rush-preview"
    import PreviewWorker from "@untitledcharts/sonolus-next-rush-preview/worker?worker"

    let { source }: { source: PreviewSource } = $props()
    let host: HTMLDivElement
    let error = $state("")
    let progress = $state(0)

    onMount(() => {
        let disposed = false
        let preview: WatchPreview | undefined

        mountWatchPreview(host, source, {
            worker: new PreviewWorker(),
            onProgress: value => progress = value,
        }).then(player => {
            if (disposed) player.dispose()
            else preview = player
        }).catch(reason => {
            if (!disposed) error = reason instanceof Error ? reason.message : String(reason)
        })

        return () => {
            disposed = true
            preview?.dispose()
        }
    })
</script>

<div bind:this={host} style="width:100%;height:300px"></div>
{#if progress < 1 && !error}<progress value={progress}></progress>{/if}
{#if error}<p role="alert">{error}</p>{/if}
```

## Python hosting with FastAPI

UntitledCharts’ [FastAPI web server](https://github.com/UntitledCharts/sonolus-server-web-fastapi) serves its `dist/` directory at `<prefix>/dist/`. Extract `sonolus-next-rush-preview.zip` from [the latest release](https://github.com/UntitledCharts/sonolus-next-rush-preview/releases/latest) into the FastAPI project’s `dist/sonolus-next-rush-preview/` directory. For a local build, copy `dist/*.js` and `dist/sonolus_next_rush_preview*.wasm` there instead. In that directory, save the resource URLs in `assets.json` using the same keys as `source` above, and add this `index.html`.

```html
<!doctype html>
<meta charset="utf-8">
<div id="chart-preview" style="width:100%;height:300px"></div>
<script type="module">
    import { mountWatchPreview } from "./index.js"

    const response = await fetch("./assets.json")
    if (!response.ok) throw new Error("Could not load chart resources")
    const source = await response.json()
    await mountWatchPreview(document.querySelector("#chart-preview"), source)
</script>
```

Run `python main.py` from the FastAPI project and open `<prefix>/dist/sonolus-next-rush-preview/index.html`. For private buckets, serve the resource URL object from an authenticated Python route that generates fresh presigned URLs and fetch that route in place of `./assets.json`.

## Render a frame with WASI 0.3

The `preview-frame.wasip3.wasm` command runs the Watch interpreter outside a browser. With Wasmtime and a directory containing the Sonolus resources, run

```sh
wasmtime run -S p3 --dir ./resources::/data dist/preview-frame.wasip3.wasm \
    /data/EngineWatchData /data/LevelData 2.5 /data/EngineConfiguration /data/EngineRom /data/options.json > frame.bin
```

The first three arguments are Watch data, level data and the seek time in seconds. The remaining paths are optional in the order shown. The options file accepts the same aspect ratio and resource names as the runtime, for example `{"aspect":1.7777778,"skin":["#LANE"]}`. Standard output contains one little-endian binary frame in the format read by `FrameData.from` in `web/frame.ts`. A host renderer draws the sprites with its own textures.

## Build and checks

Use Node.js 24 and stable Rust with rustfmt and Clippy. Run the local checks with the following commands.

```sh
rustup target add wasm32-unknown-unknown wasm32-wasip3
npm ci
npm run check
```

Run `npm run hooks` to install the pre-push hook. It runs `npm run check`, which checks formatting, lints the WebAssembly and WASI targets, runs Rust unit tests and checks web types. On branch pushes and pull requests, **Check renderer** also checks desktop types using the web declarations.

To build all WebAssembly variants and run the browser tests locally, install Wasmtime with WASI 0.3 support and run the following commands.

```sh
rustup toolchain install nightly-2026-12-09 --profile minimal --component rust-src --target wasm32-unknown-unknown
npx playwright install chromium
npm run test:release
```

### Standalone builds

After running `npm ci` and `npm run build` in the repository root, run the following commands from the root.

```sh
npm ci --prefix desktop
npm run build --prefix desktop
```

Open `desktop/app/index.html` directly, run `npm start --prefix desktop` to launch the desktop app or run `npm run package --prefix desktop` to package it under `desktop/out/`. The desktop build reads the version from the root package.

## Release

**Build release** runs the full build and integration tests for published releases, `v*` tags and manual rebuilds of existing releases. It packages the npm tarball, the static web ZIP and the standalone HTML.

Publish a GitHub release with the tag you want to build. The workflow builds that tag and attaches these files and the Windows, macOS and Linux archives to the same release, replacing any assets with the same names. To rebuild an existing release, run **Build release** from the Actions tab and enter its tag in `release_tag`.

If the repository uses immutable releases, push a `v<version>` tag first. The workflow creates a draft with the assets attached. Publish the draft after the workflow completes.
