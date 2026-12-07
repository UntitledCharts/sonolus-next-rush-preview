const overrideKey = "sonolus-next-rush-preview:override-replay"
// used when the page cannot store anything, so the choice still lasts while the page is open
let overrideInMemory: boolean | undefined

function storage(): Storage | null {
    try {
        return globalThis.localStorage ?? null
    } catch {
        return null
    }
}

/** Whether the viewer chose to watch replays with their own settings. False until they choose. */
export function getReplayOverridePreference(): boolean {
    try {
        const stored = storage()?.getItem(overrideKey)
        if (stored === "1" || stored === "0") return stored === "1"
    } catch {
        // storage can be blocked by the browser
    }
    return overrideInMemory ?? false
}

/** Remembers the viewer's choice for replays opened later, in this browser. */
export function setReplayOverridePreference(enabled: boolean): void {
    overrideInMemory = enabled
    try {
        storage()?.setItem(overrideKey, enabled ? "1" : "0")
    } catch {
        // the choice lasts while the page is open
    }
}

const fpsCounterKey = "sonolus-next-rush-preview:fps-counter"
let fpsCounterInMemory = false

/** Whether the viewer turned on the FPS counter. */
export function getFpsCounterPreference(): boolean {
    try {
        const stored = storage()?.getItem(fpsCounterKey)
        if (stored === "1" || stored === "0") return stored === "1"
    } catch {
        // storage can be blocked by the browser
    }
    return fpsCounterInMemory
}

export function setFpsCounterPreference(enabled: boolean): void {
    fpsCounterInMemory = enabled
    try {
        storage()?.setItem(fpsCounterKey, enabled ? "1" : "0")
    } catch {
        // the choice lasts while the page is open
    }
}
