import type { WatchPreview } from "./index.js"
import type { EngineOption } from "./types.js"
import type { Translate } from "./localization.js"

function field(option: EngineOption, available: boolean) {
    const row = document.createElement("label")
    const name = document.createElement("span")
    const setText = (translate: Translate) => {
        name.textContent = translate(option.title ?? option.name, option.name)
        if (option.description) name.title = translate(option.description)
        if (!available) row.title = translate(option.name === "#HAPTIC" ? "hapticUnavailable" : "watchUnavailable")
    }
    if (!available) row.classList.add("unavailable")
    row.append(name)
    if (option.type === "select") {
        const input = document.createElement("select")
        input.append(...option.values.map((_, index) => new Option("", String(index))))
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
        return { row, value: () => Number(input.checked), update: (value: number) => { input.checked = value !== 0 }, localize: setText }
    }
    input.type = "range"
    input.min = String(option.min)
    input.max = String(option.max)
    input.step = option.step > 0 ? String(option.step) : "any"
    const value = document.createElement("span")
    value.setAttribute("aria-hidden", "true")
    const readout = () => { value.textContent = input.value }
    input.addEventListener("input", readout)
    row.append(value)
    return { row, value: () => input.valueAsNumber, update: (value: number) => { input.value = String(value); readout() }, localize: setText }
}

export function createSettings(player: WatchPreview, translate: Translate) {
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
        option.type === "select" || option.type === "toggle" || option.type === "slider").map(option => {
        const key = option.category ?? ""
        let group = groups.get(key)
        if (!group) {
            group = document.createElement("fieldset")
            if (key) {
                const legend = document.createElement("legend")
                legends.set(key, legend)
                group.append(legend)
            }
            form.append(group)
            groups.set(key, group)
        }
        const input = field(option, player.isOptionAvailable(option.name))
        group.append(input.row)
        return { name: option.name, ...input }
    })
    if (!fields.length) return null
    const error = document.createElement("div")
    error.setAttribute("role", "alert")
    const apply = document.createElement("button")
    apply.type = "submit"
    form.append(error, apply)

    const initial = new Map<string, number>()
    const refresh = () => {
        const values = player.getOptions()
        for (const input of fields) {
            input.update(values[input.name])
            initial.set(input.name, input.value())
        }
    }
    refresh()
    player.addEventListener("optionschange", refresh)
    form.addEventListener("submit", async event => {
        event.preventDefault()
        error.textContent = ""
        const changes = fields.map(input => [input.name, input.value()] as const)
            .filter(([name, value]) => value !== initial.get(name))
        apply.disabled = true
        apply.textContent = translate("applying")
        for (const group of groups.values()) group.disabled = true
        try {
            await player.setOptions(Object.fromEntries(changes))
            details.open = false
            summary.focus()
        } catch (reason) {
            error.textContent = reason instanceof Error ? reason.message : String(reason)
        } finally {
            for (const group of groups.values()) group.disabled = false
            apply.disabled = false
            apply.textContent = translate("apply")
        }
    })
    const localize = (next: Translate) => {
        translate = next
        summary.textContent = translate("settings")
        form.setAttribute("aria-label", translate("engineSettings"))
        apply.textContent = translate(apply.disabled ? "applying" : "apply")
        for (const [key, legend] of legends) legend.textContent = translate(categories.get(key) ?? key, key)
        for (const input of fields) input.localize(translate)
    }
    localize(translate)
    return { element: details, localize }
}
