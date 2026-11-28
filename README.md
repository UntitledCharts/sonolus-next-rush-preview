# Sonolus Watch Preview

Rust/WebAssembly로 Sonolus Watch 빌드와 LevelData를 실행하는 웹 차트 플레이어입니다. 노트, 슬라이드, 스테이지와 타이밍은 제공한 Next RUSH 엔진 빌드의 로직을 따릅니다.

## 프론트엔드에 삽입

빌드한 패키지를 설치한 다음 클라이언트에서 호출합니다. Next.js에서는 Client Component의 effect에서 호출하고 컴포넌트를 해제할 때 `dispose()`를 호출합니다.

```html
<div id="chart-preview" style="width:100%;height:300px"></div>
```

```js
import { mountWatchPreview } from "@untitledcharts/sonolus-watch-preview"

const preview = await mountWatchPreview(document.querySelector("#chart-preview"), {
    watch: "/sonolus/EngineWatchData",
    configuration: "/sonolus/EngineConfiguration",
    rom: "/sonolus/EngineRom",
    level: "/sonolus/LevelData",
    skin: { data: "/sonolus/SkinData", texture: "/sonolus/SkinTexture" },
    particle: { data: "/sonolus/ParticleData", texture: "/sonolus/ParticleTexture" },
    effect: { data: "/sonolus/EffectData", audio: "/sonolus/EffectAudio" },
    bgm: "/sonolus/LevelBgm",
})
```

엔진 파일은 `sonolus-next-rush-engine` npm 패키지의 동명 export에서 가져와 프론트엔드와 함께 서빙할 수 있습니다. 엔진과 리소스는 Sonolus의 gzip JSON 또는 일반 JSON을 받으며 ROM은 little-endian float32 바이너리를 받습니다. `EffectAudio`는 Sonolus ZIP 아카이브입니다. 파일은 URL, `Blob`, `ArrayBuffer`, `Uint8Array`로 전달할 수 있습니다. 교차 출처 URL은 서버에서 CORS를 허용해야 합니다.

`WatchPreview.create(canvas, source)`를 사용하면 자체 UI에 연결할 수 있습니다. `play()`, `pause()`, `seek(seconds)`와 `timeupdate`, `seeked`, `ended` 이벤트를 제공합니다. `runtime.options`에서 엔진 설정의 이름으로 값을 지정할 수 있습니다. 브라우저는 WebGL 2와 WebAssembly를 사용합니다.

현재 지원하는 모드는 차트 자동 재생 Watch입니다.

## 빌드 및 검증

```sh
rustup target add wasm32-unknown-unknown
npm ci
npx playwright install chromium
npm run check
npm pack
```

`npm run hooks`로 로컬 pre-push 훅을 설치하면 푸시 전에 같은 검증을 실행합니다. GitHub Actions는 푸시와 PR에서 실행합니다.
