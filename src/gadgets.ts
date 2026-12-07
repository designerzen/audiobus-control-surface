import { EVENT_CHANGE, EVENT_CHECKED_CHANGE, EVENT_VALUE_CHANGE } from "./events"

/** The gadgets need form-associated custom elements; without them the markup stays plain. */
const upgradable = () => typeof HTMLElement.prototype.attachInternals === "function"

function make<T extends HTMLElement>(tag: string, ...children: Array<Node | string>): T {
	const node = document.createElement(tag) as T
	node.append(...children)
	return node
}

function feedback(): HTMLParagraphElement {
	const status = make<HTMLParagraphElement>("p")
	status.dataset.feedback = ""
	status.setAttribute("role", "status")
	status.setAttribute("aria-atomic", "true")
	status.className = "cs-sr-only"
	return status
}

/** An accessible-gadgets switch that reports each change of its checked state. */
export function gadgetSwitch(text: string, checked: boolean, change: (checked: boolean) => void) {
	if (upgradable()) {
		void import("accessible-gadgets/src/components/switch")
	}
	const control = make<HTMLElement & { checked: boolean }>("ui-switch", make("ui-switch-thumb"))
	const label = make("label", make("span", text), control)
	label.className = "cs-gadget-choice"
	if (checked) {
		control.setAttribute("default-checked", "")
	}
	control.addEventListener(EVENT_CHECKED_CHANGE, (event) =>
		change(Boolean((event as CustomEvent<{ value: boolean }>).detail?.value))
	)
	return { host: make("ag-switch", make("ui-field", label), feedback()), control }
}

/** An accessible-gadgets select that reports each newly chosen value. */
export function gadgetSelect(
	text: string,
	choices: ReadonlyArray<{ name: string; value: string; swatch?: string }>,
	selected: string,
	change: (value: string) => void = () => {}
) {
	if (upgradable()) {
		void import("accessible-gadgets/src/components/select")
	}
	const control = make<HTMLElement & { value: string }>("ui-select"),
		caption = make("ui-select-label", make("label", text)),
		trigger = make<HTMLButtonElement>("button", make("ui-select-value")),
		content = make("ui-select-content")
	caption.setAttribute("as-child", "")
	trigger.type = "button"
	trigger.className = "select-trigger"
	control.setAttribute("default-value", selected)
	for (const choice of choices) {
		const indicator = make("ui-select-item-indicator", "✓")
		indicator.setAttribute("aria-hidden", "true")
		const name = make("ui-select-item-text", choice.name)
		if (choice.swatch) {
			const swatch = make("span")
			swatch.className = "cs-swatch"
			swatch.setAttribute("aria-hidden", "true")
			swatch.style.setProperty("--cs-swatch", choice.swatch)
			name.prepend(swatch)
		}
		const item = make("ui-select-item", name, indicator)
		item.setAttribute("value", choice.value)
		content.append(item)
	}
	control.append(caption, make("ui-select-trigger", trigger), content)
	let current = selected
	control.addEventListener(EVENT_VALUE_CHANGE, (event) => {
		const value = (event as CustomEvent<{ value: string }>).detail?.value
		if (typeof value === "string") {
			current = value
			change(value)
		}
	})
	return {
		host: make("ag-select", control, feedback()),
		control,
		/** The chosen value, tracked from the gadget's own change events. */
		value: () => current
	}
}

/** An accessible-gadgets slider with − / + buttons that reports each committed value. */
export function gadgetSlider(
	text: string,
	options: { min: number; max: number; step: number; value: number; unit?: string },
	change: (value: number) => void = () => {}
) {
	if (upgradable()) {
		void import("accessible-gadgets/src/components/slider")
	}
	const host = make<HTMLElement & { value: number }>("ag-slider")
	host.setAttribute("label", text)
	for (const name of ["min", "max", "step", "value"] as const) {
		host.setAttribute(name, String(options[name]))
	}
	if (options.unit) {
		host.setAttribute("units", options.unit)
	}
	let current = options.value
	host.addEventListener(EVENT_CHANGE, (event) => {
		event.stopPropagation()
		const value = Number(host.value)
		if (Number.isFinite(value) && value !== current) {
			current = value
			change(value)
		}
	})
	return { host, value: () => current }
}

/** An accessible-gadgets text field that reports its value once committed. */
export function gadgetInput(text: string, value: string, change: (value: string) => void) {
	if (upgradable()) {
		void import("accessible-gadgets/src/components/input")
	}
	const control = make<HTMLInputElement>("input"),
		caption = make<HTMLLabelElement>("label", text)
	control.id = `cs-field-${crypto.randomUUID()}`
	control.value = value
	caption.htmlFor = control.id
	const slot = make("ui-field-label", caption)
	slot.setAttribute("as-child", "")
	control.addEventListener(EVENT_CHANGE, () => change(control.value))
	return { host: make("ag-input", make("ui-field", slot, make("ui-input", control))), control }
}

/** An accessible-gadgets radio group: one click picks a value, arrow keys move between them. */
export function gadgetRadio(
	text: string,
	choices: ReadonlyArray<{ name: string; value: string }>,
	selected: string,
	change: (value: string) => void = () => {}
) {
	if (upgradable()) {
		void import("accessible-gadgets/src/components/radio")
	}
	const legend = make("legend", text),
		group = make("ui-radio-group")
	legend.id = `cs-radio-${crypto.randomUUID()}`
	group.setAttribute("aria-labelledby", legend.id)
	group.setAttribute("default-value", selected)
	for (const choice of choices) {
		const radio = make("ui-radio", make("ui-radio-indicator"))
		radio.setAttribute("value", choice.value)
		radio.setAttribute("aria-label", `${text} ${choice.name}`)
		const label = make("label", radio, choice.name)
		label.className = "radio-choice"
		group.append(label)
	}
	let current = selected
	group.addEventListener(EVENT_VALUE_CHANGE, (event) => {
		const value = (event as CustomEvent<{ value: string }>).detail?.value
		if (typeof value === "string") {
			current = value
			change(value)
		}
	})
	return {
		host: make("ag-radio", make("ui-field-set", make("fieldset", legend, group)), feedback()),
		group,
		value: () => current
	}
}
