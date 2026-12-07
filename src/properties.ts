import { EVENT_ABORT, EVENT_CLICK, EVENT_CLOSE, EVENT_KEY_DOWN } from "./events"
import { gadgetInput, gadgetSelect, gadgetSwitch } from "./gadgets"
import { MAX_STEPS, RESPONSE_WIDGETS, STEP_WIDGETS } from "./model"
import type { SurfaceWidget, WidgetType } from "./types"

/** TouchOSC-style colour swatches; the first entry keeps the component's own colour. */
export const GADGET_COLORS: ReadonlyArray<{ name: string; value: string }> = [
	{ name: "Red", value: "#ff453a" },
	{ name: "Orange", value: "#ff9f0a" },
	{ name: "Yellow", value: "#ffd60a" },
	{ name: "Lime", value: "#a8e01b" },
	{ name: "Green", value: "#30d158" },
	{ name: "Teal", value: "#2ee6c8" },
	{ name: "Cyan", value: "#40c8ff" },
	{ name: "Blue", value: "#3d7bff" },
	{ name: "Indigo", value: "#7d6bff" },
	{ name: "Purple", value: "#bf5af2" },
	{ name: "Magenta", value: "#ff3bd4" },
	{ name: "Pink", value: "#ff6f9f" },
	{ name: "White", value: "#f2f2f7" },
	{ name: "Grey", value: "#8e8e93" }
]
const STEP_CHOICES = [2, 3, 4, 5, 6, 8, 9, 12, 13, 16, 17, 24, 25, MAX_STEPS]

export interface PropertiesOptions {
	config: SurfaceWidget
	widget: WidgetType
	/** Interchangeable widget styles for this control; a choice appears when there are several. */
	styles: WidgetType[]
	restyle(widget: WidgetType): void
	/** The bound control's own label, offered as the default name. */
	controlLabel: string
	/** CSS colour of the component, for the "Component colour" swatch. */
	componentColor: string
	signal: AbortSignal
	/** Apply a changed property: rebuild the surface and save. */
	change(summary: string): void
	closed(): void
}

/**
 * One inspector for a gadget's appearance and behaviour, like TouchOSC's control
 * properties: name, colour, button type, touch response, grid steps and lock. Each
 * change applies at once so the surface behind the dialog previews it.
 */
export function propertiesDialog(options: PropertiesOptions): HTMLDialogElement {
	const { config, widget, controlLabel } = options
	const name = () => config.label?.trim() || controlLabel
	const dialog = document.createElement("dialog"),
		heading = document.createElement("h3"),
		fields = document.createElement("div"),
		done = document.createElement("button")
	dialog.className = "cs-size-dialog cs-properties-dialog"
	dialog.setAttribute("aria-labelledby", (heading.id = `cs-properties-${crypto.randomUUID()}`))
	dialog.addEventListener(EVENT_KEY_DOWN, (event) => event.stopPropagation())
	heading.textContent = `${name()} properties`
	fields.className = "cs-properties"

	const label = gadgetInput("Name", config.label ?? "", (value) => {
		const next = value.trim().slice(0, 60)
		if (next && next !== controlLabel) {
			config.label = next
		} else {
			delete config.label
		}
		label.control.value = config.label ?? ""
		heading.textContent = `${name()} properties`
		options.change(`${name()} renamed`)
	})
	label.control.placeholder = controlLabel
	label.control.maxLength = 60
	fields.append(label.host)

	fields.append(
		gadgetSelect(
			"Colour",
			[
				{ name: "Component colour", value: "", swatch: options.componentColor },
				...GADGET_COLORS.map((c) => ({ ...c, swatch: c.value }))
			],
			config.color ?? "",
			(value) => {
				if (value) {
					config.color = value
				} else {
					delete config.color
				}
				const colour = GADGET_COLORS.find((c) => c.value === value)?.name
				options.change(`${name()} colour set to ${colour ?? "component colour"}`)
			}
		).host
	)

	if (options.styles.length > 1) {
		fields.append(
			gadgetSelect(
				"Style",
				options.styles.map((style) => ({
					name: style[0].toUpperCase() + style.slice(1).replace(/-/g, " "),
					value: style
				})),
				widget,
				(value) => {
					if (value !== widget) {
						options.restyle(value as WidgetType)
					}
				}
			).host
		)
	}

	if (widget === "toggle") {
		fields.append(
			gadgetSwitch("Momentary: on only while held", !!config.momentary, (checked) => {
				if (checked) {
					config.momentary = true
				} else {
					delete config.momentary
				}
				options.change(`${name()} is ${checked ? "momentary" : "latching"}`)
			}).host
		)
	}

	if (RESPONSE_WIDGETS.includes(widget)) {
		fields.append(
			gadgetSelect(
				"Touch response",
				[
					{ name: "Absolute: jump to the touch", value: "absolute" },
					{ name: "Relative: move from the current value", value: "relative" }
				],
				config.response ?? "absolute",
				(value) => {
					if (value === "relative") {
						config.response = "relative"
					} else {
						delete config.response
					}
					options.change(`${name()} response is ${value}`)
				}
			).host
		)
	}

	if (STEP_WIDGETS.includes(widget)) {
		fields.append(
			gadgetSelect(
				"Steps",
				[
					{ name: "Continuous", value: "" },
					...STEP_CHOICES.map((steps) => ({
						name: `${steps} positions`,
						value: String(steps)
					}))
				],
				config.steps ? String(config.steps) : "",
				(value) => {
					if (value) {
						config.steps = Number(value)
					} else {
						delete config.steps
					}
					options.change(
						value ? `${name()} snaps to ${value} positions` : `${name()} is continuous`
					)
				}
			).host
		)
	}

	fields.append(
		gadgetSwitch("Lock position and size", !!config.locked, (checked) => {
			if (checked) {
				config.locked = true
			} else {
				delete config.locked
			}
			options.change(`${name()} ${checked ? "locked" : "unlocked"}`)
		}).host
	)

	done.type = "button"
	done.textContent = "Done"
	done.className = "cs-primary-action"
	done.addEventListener(EVENT_CLICK, () => dialog.close(), { signal: options.signal })
	dialog.append(heading, fields, done)
	dialog.addEventListener(
		EVENT_CLOSE,
		() => {
			dialog.remove()
			options.closed()
		},
		{ once: true }
	)
	options.signal.addEventListener(EVENT_ABORT, () => dialog.close(), { once: true })
	return dialog
}