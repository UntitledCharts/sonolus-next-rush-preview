import { packager } from "@electron/packager"
import checksums from "electron/checksums.json" with { type: "json" }
import pkg from "./package.json" with { type: "json" }

await packager({
    dir: "app",
    arch: process.platform === "darwin" ? ["arm64", "x64"] : process.arch,
    out: "out",
    overwrite: true,
    asar: true,
    prune: false,
    appBundleId: "com.untitledcharts.sonolus-next-rush-preview",
    electronVersion: pkg.devDependencies.electron,
    download: { checksums },
})
