import type { WatchPreview } from "./index.js"
import type { EngineOption, TapIndicators } from "./types.js"
import type { Translate } from "./localization.js"
import { tapIndicatorChoices } from "./touches.js"

let currentTranslate: Translate = text => text

export interface FpsCounterToggle {
    readonly enabled: boolean
    set(enabled: boolean): void
}

/**
 * Lets the readout beside a slider take a typed number: tapping it swaps in a number field until the
 * value is entered. The readout looks as before until then.
 */
export function editableValue(readout: HTMLElement, slider: HTMLInputElement, scale = 1, translate = () => currentTranslate) {
    // the readout stays out of the slider's accessible name; keyboards and screen readers use the slider itself
    readout.setAttribute("aria-hidden", "true")
    readout.style.cursor = "text"
    const label = () => { readout.title = translate()("editValue") }
    label()
    const open = (event: Event) => {
        event.preventDefault()
        event.stopPropagation()
        if (slider.matches(":disabled") || readout.hidden) return
        const field = document.createElement("input")
        field.type = "number"
        field.inputMode = "decimal"
        field.className = "value-input"
        field.setAttribute("part", "settings-value settings-value-input")
        field.setAttribute("aria-label", translate()("editValue"))
        const min = Number(slider.min), max = Number(slider.max)
        field.min = String(min * scale)
        field.max = String(max * scale)
        field.step = slider.step === "any" ? "any" : String(Number(slider.step) * scale)
        field.value = String(Math.round(slider.valueAsNumber * scale * 1e6) / 1e6)
        field.style.width = `${Math.max(4, readout.textContent?.length ?? 0) + 2}ch`
        let done = false
        const close = (commit: boolean) => {
            if (done) return
            done = true
            if (commit && field.value.trim() !== "" && Number.isFinite(field.valueAsNumber)) {
                // the slider clamps and rounds to its step, as dragging would
                slider.value = String(field.valueAsNumber / scale)
                slider.dispatchEvent(new Event("input", { bubbles: true }))
                slider.dispatchEvent(new Event("change", { bubbles: true }))
            }
            field.replaceWith(readout)
        }
        field.addEventListener("keydown", key => {
            if (key.key === "Enter") {
                key.preventDefault()
                close(true)
            } else if (key.key === "Escape") {
                key.preventDefault()
                key.stopPropagation()
                close(false)
            }
        })
        field.addEventListener("blur", () => close(true))
        field.addEventListener("click", click => { click.preventDefault(); click.stopPropagation() })
        readout.replaceWith(field)
        field.focus()
        field.select()
    }
    readout.addEventListener("click", open)
    return label
}

function field(option: EngineOption, available = true) {
    const row = document.createElement("label")
    row.setAttribute("part", available ? "settings-row" : "settings-row settings-unavailable")
    const name = document.createElement("span")
    name.setAttribute("part", "settings-label")
    const setText = (translate: Translate) => {
        name.textContent = translate(option.title ?? option.name, option.name)
        if (option.description) name.title = translate(option.description)
        if (!available) row.title = translate("unavailableOption")
    }
    row.append(name)
    if (option.type === "select") {
        const input = document.createElement("select")
        input.append(...option.values.map((_, index) => new Option("", String(index))))
        input.setAttribute("part", "settings-input settings-select")
        input.disabled = !available
        row.append(input)
        return {
            row,
            value: () => Number(input.value),
            update: (value: number) => { input.value = String(value) },
            localize(translate: Translate) {
                setText(translate)
                option.values.forEach((value, index) => { input.options[index].text = translate(value) || String(index + 1) })
            },
        }
    }
    const input = document.createElement("input")
    row.append(input)
    input.disabled = !available
    if (option.type === "toggle") {
        input.type = "checkbox"
        input.setAttribute("part", "settings-input settings-checkbox")
        return { row, value: () => Number(input.checked), update: (value: number) => { input.checked = value !== 0 }, localize: setText }
    }
    input.type = "range"
    input.setAttribute("part", "settings-input settings-slider")
    input.min = String(option.min)
    input.max = String(option.max)
    input.step = option.step > 0 ? String(option.step) : "any"
    const value = document.createElement("span")
    value.setAttribute("aria-hidden", "true")
    value.setAttribute("part", "settings-value")
    const readout = () => { value.textContent = input.value }
    input.addEventListener("input", readout)
    row.append(value)
    const relabel = available ? editableValue(value, input) : undefined
    return {
        row, value: () => input.valueAsNumber, update: (value: number) => { input.value = String(value); readout() },
        localize(translate: Translate) {
            setText(translate)
            relabel?.()
        },
    }
}

interface TapInput {
    row: HTMLLabelElement
    value: HTMLSpanElement
    input: HTMLInputElement | HTMLSelectElement
    render(settings: TapIndicators, translate: Translate): void
}

function tapInput(label: string, input: HTMLInputElement | HTMLSelectElement, part: string,
    show: (settings: TapIndicators, translate: Translate) => string | void): TapInput {
    const row = document.createElement("label")
    row.setAttribute("part", "settings-row")
    const name = document.createElement("span")
    name.setAttribute("part", "settings-label")
    input.setAttribute("part", `settings-input ${part}`)
    const value = document.createElement("span")
    value.setAttribute("aria-hidden", "true")
    value.setAttribute("part", "settings-value")
    row.append(name, input)
    return {
        row,
        value,
        input,
        render(settings, translate) {
            name.textContent = translate(label)
            const text = show(settings, translate)
            if (typeof text !== "string") return
            value.textContent = text
            if (!value.isConnected && !row.querySelector("[part~=settings-value-input]")) row.append(value)
        },
    }
}

function tapIndicatorGroup(player: WatchPreview, report: (error: unknown) => void) {
    const group = document.createElement("fieldset")
    group.setAttribute("part", "settings-group tap-indicators")
    const heading = document.createElement("legend")
    heading.setAttribute("part", "settings-heading")
    group.append(heading)
    let translate: Translate = text => text
    const apply = (changes: Partial<TapIndicators>) => { void player.setTapIndicators(changes).catch(report) }
    const toggle = () => {
        const input = document.createElement("input")
        input.type = "checkbox"
        input.addEventListener("change", () => apply({ enabled: input.checked }))
        return tapInput("tapShow", input, "settings-checkbox", settings => { input.checked = settings.enabled })
    }
    const select = (key: keyof typeof tapIndicatorChoices, label: string) => {
        const input = document.createElement("select")
        input.append(...tapIndicatorChoices[key].map(value => new Option("", value)))
        input.addEventListener("change", () => apply({ [key]: input.value }))
        return tapInput(label, input, "settings-select", (settings, translate) => {
            for (let i = 0; i < input.options.length; i++) input.options[i].text = translate(`${key}:${input.options[i].value}`)
            input.value = settings[key]
        })
    }
    const slider = (key: "size" | "opacity" | "trail", label: string, [min, max, step]: number[],
        readout: (value: number, translate: Translate) => string, scale = 1) => {
        const input = document.createElement("input")
        input.type = "range"
        input.min = String(min)
        input.max = String(max)
        input.step = String(step)
        input.addEventListener("input", () => apply({ [key]: input.valueAsNumber }))
        const item = tapInput(label, input, "settings-slider", (settings, translate) => {
            input.value = String(settings[key])
            return readout(settings[key], translate)
        })
        editableValue(item.value, input, scale, () => translate)
        return item
    }
    const color = (key: "color" | "outline", label: string) => {
        const input = document.createElement("input")
        input.type = "color"
        input.addEventListener("input", () => apply({ [key]: input.value }))
        return tapInput(label, input, "settings-color", settings => { input.value = settings[key] })
    }
    const enabled = toggle()
    const inputs = [
        enabled,
        select("skin", "tapStyle"),
        slider("size", "tapSize", [0.5, 2, 0.05], value => `${value.toFixed(2)}×`),
        slider("opacity", "tapOpacity", [0.1, 1, 0.05], value => `${Math.round(value * 100)}%`, 100),
        color("color", "tapColor"),
        color("outline", "tapOutline"),
        select("motion", "tapMotion"),
        slider("trail", "tapTrail", [0, 0.6, 0.01], (value, translate) => value ? `${value.toFixed(2)} s` : translate("tapLastStep")),
        select("trailStyle", "tapTrailStyle"),
        select("release", "tapRelease"),
    ]
    group.append(...inputs.map(input => input.row))
    const render = () => {
        const settings = player.tapIndicators
        heading.textContent = translate("tapIndicators")
        for (const item of inputs) {
            item.render(settings, translate)
            if (item !== enabled) item.input.disabled = !settings.enabled
        }
    }
    player.addEventListener("tapindicatorschange", render)
    return {
        element: group,
        localize(next: Translate) {
            translate = next
            render()
        },
    }
}

export function createSettings(player: WatchPreview, translate: Translate, counter: FpsCounterToggle) {
    const categories = new Map(player.optionCategories.map(category => [category.name, category.title]))
    const groups = new Map<string, HTMLFieldSetElement>()
    const legends = new Map<string, HTMLLegendElement>()
    const details = document.createElement("details")
    details.className = "settings"
    const summary = document.createElement("summary")
    summary.setAttribute("part", "settings-toggle")
    const form = document.createElement("form")
    form.className = "settings-panel"
    form.setAttribute("part", "settings-panel")
    details.append(summary, form)
    const fields = player.engineOptions.filter(option =>
        (option.type === "select" || option.type === "toggle" || option.type === "slider")
        && player.isOptionShown(option.name)).map(option => {
        const key = option.category ?? ""
        let group = groups.get(key)
        if (!group) {
            group = document.createElement("fieldset")
            group.setAttribute("part", "settings-group")
            if (key) {
                const legend = document.createElement("legend")
                legend.setAttribute("part", "settings-heading")
                legends.set(key, legend)
                group.append(legend)
            }
            form.append(group)
            groups.set(key, group)
        }
        const available = player.isOptionAvailable(option.name)
        const input = field(option, available)
        group.append(input.row)
        return { name: option.name, available, ...input }
    })
    // a replay with recorded options plays them unless the viewer chooses their own
    const override = player.getRecordedOptions() && fields.length ? (() => {
        const group = document.createElement("fieldset")
        group.setAttribute("part", "settings-group replay-options")
        const row = document.createElement("label")
        row.setAttribute("part", "settings-row settings-override")
        const name = document.createElement("span")
        name.setAttribute("part", "settings-label")
        const input = document.createElement("input")
        input.type = "checkbox"
        input.setAttribute("part", "settings-input settings-checkbox settings-override-toggle")
        // the description stays visible, as phones cannot show a hover title
        const note = document.createElement("div")
        note.setAttribute("part", "settings-note")
        note.id = `sonolus-preview-override-${Math.random().toString(36).slice(2)}`
        input.setAttribute("aria-describedby", note.id)
        const status = document.createElement("span")
        const hint = document.createElement("span")
        note.append(status, hint)
        row.append(name, input)
        group.append(row, note)
        input.addEventListener("change", async () => {
            report("")
            input.disabled = true
            try {
                await player.setOverrideReplayOptions(input.checked)
            } catch (reason) {
                input.checked = player.overrideReplayOptions
                report(reason)
            } finally {
                input.disabled = false
                lock()
            }
        })
        return {
            element: group,
            localize(translate: Translate) {
                name.textContent = translate("overrideReplay")
                row.title = translate("overrideReplayHint")
                status.textContent = player.optionsLocked ? `${translate("replaySettingsLocked")} ` : ""
                hint.textContent = translate("overrideReplayHint")
            },
            update() { input.checked = player.overrideReplayOptions },
        }
    })() : null
    if (override) form.prepend(override.element)
    // the recorded options of a replay cannot be changed, only replaced by the viewer's own
    const lock = () => {
        const locked = player.optionsLocked
        for (const group of groups.values()) group.disabled = locked
        sync()
        override?.update()
        override?.localize(translate)
    }
    const mixer = document.createElement("fieldset")
    mixer.setAttribute("part", "settings-group volume-group")
    const mixerHeading = document.createElement("legend")
    mixerHeading.setAttribute("part", "settings-heading")
    mixer.append(mixerHeading)
    const volumes = (["bgmVolume", "sfxVolume"] as const).map(name => {
        const input = field({ name, type: "slider", def: 1, min: 0, max: 100, step: 1 })
        const slider = input.row.querySelector("input")!
        const part = name === "bgmVolume" ? "bgm-volume" : "sfx-volume"
        slider.setAttribute("part", `settings-input settings-slider ${part}`)
        slider.addEventListener("input", () => { player[name] = input.value() / 100 })
        mixer.append(input.row)
        return { name, ...input }
    })
    const updateVolume = () => {
        for (const input of volumes) input.update(Math.round(player[input.name] * 100))
    }
    updateVolume()
    player.addEventListener("volumechange", updateVolume)
    form.prepend(mixer)
    // a setting of the page, applied at once, above every group
    const fpsRow = document.createElement("label")
    fpsRow.setAttribute("part", "settings-row fps-counter-row")
    const fpsName = document.createElement("span")
    fpsName.setAttribute("part", "settings-label")
    const fpsInput = document.createElement("input")
    fpsInput.type = "checkbox"
    fpsInput.setAttribute("part", "settings-input settings-checkbox fps-counter-toggle")
    fpsInput.checked = counter.enabled
    fpsInput.addEventListener("change", () => counter.set(fpsInput.checked))
    fpsRow.append(fpsName, fpsInput)
    form.prepend(fpsRow)
    const error = document.createElement("div")
    error.setAttribute("role", "alert")
    error.setAttribute("part", "settings-error")
    const apply = document.createElement("button")
    apply.type = "submit"
    apply.setAttribute("part", "settings-apply")
    // pinned to the bottom of the panel while there are changes to apply, so no scrolling is needed to reach it
    const actions = document.createElement("div")
    actions.className = "settings-actions"
    actions.setAttribute("part", "settings-actions")
    actions.hidden = true
    const initial = new Map<string, number>()
    const changed = () => fields.some(input => input.available && input.value() !== initial.get(input.name))
    function sync() {
        apply.hidden = player.optionsLocked || (!apply.disabled && !changed())
        actions.hidden = apply.hidden && !error.textContent
    }
    function report(reason: unknown) {
        error.textContent = reason === "" ? "" : reason instanceof Error ? reason.message : String(reason)
        sync()
    }
    const taps = player.hasTouches ? tapIndicatorGroup(player, report) : null
    if (taps) mixer.after(taps.element)
    actions.append(error)
    if (fields.length) actions.append(apply)
    if (fields.length || taps) form.append(actions)
    for (const group of groups.values()) {
        group.addEventListener("input", sync)
        group.addEventListener("change", sync)
    }

    const refresh = () => {
        const values = player.getOptions()
        for (const input of fields) {
            input.update(values[input.name])
            initial.set(input.name, input.value())
        }
        lock()
    }
    refresh()
    player.addEventListener("optionschange", refresh)
    form.addEventListener("submit", async event => {
        event.preventDefault()
        const changes = fields.filter(input => input.available).map(input => [input.name, input.value()] as const)
            .filter(([name, value]) => value !== initial.get(name))
        // Enter in a field can submit the form while the hidden button has nothing to apply
        if (!changes.length || apply.disabled || player.optionsLocked) return
        report("")
        apply.disabled = true
        apply.textContent = translate("applying")
        for (const group of groups.values()) group.disabled = true
        try {
            await player.setOptions(Object.fromEntries(changes))
            details.open = false
            summary.focus()
        } catch (reason) {
            report(reason)
        } finally {
            for (const group of groups.values()) group.disabled = false
            apply.disabled = false
            apply.textContent = translate("apply")
            lock()
        }
    })
    const localize = (next: Translate) => {
        translate = next
        currentTranslate = next
        override?.localize(translate)
        summary.textContent = translate("settings")
        form.setAttribute("aria-label", translate("engineSettings"))
        apply.textContent = translate(apply.disabled ? "applying" : "apply")
        mixerHeading.textContent = translate("mixer")
        fpsName.textContent = translate("fpsCounter")
        for (const input of volumes) input.localize(translate)
        taps?.localize(translate)
        for (const [key, legend] of legends) legend.textContent = translate(categories.get(key) ?? key, key)
        for (const input of fields) input.localize(translate)
    }
    localize(translate)
    return { element: details, localize }
}
