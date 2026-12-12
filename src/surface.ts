import { envelopeGeometry, moveEnvelope } from "./envelope"
import { createDropdown, menuIcon } from "./dropdown"
import { VisualiserFrame, historySource, validVisualiser, VISUALISER_KINDS } from "./visualiser"
import { directDescriptor, choiceWidget, choiceGrid } from "./choices"
import { createDomControl } from "./dom"
import { contactPressure } from "./pressure"
import { sourceTheme } from "./themes"
import { isMusicGrid, musicOptions, musicRect, musicValues } from "./music"
import { PadLight } from "./pad"
import { resizeMusicGrid } from "./music-dom"
import { relativeRect } from "./relative-keys"
import { isSurfaceXRSupported } from "./xr"
import {
	EVENT_RESIZE,
	EVENT_ABORT,
	EVENT_BLUR,
	EVENT_FOCUS_IN,
	EVENT_FOCUS_OUT,
	EVENT_CHANGE,
	EVENT_CLICK,
	EVENT_CLOSE,
	EVENT_DRAG_START,
	EVENT_DRAG_OVER,
	EVENT_DROP,
	EVENT_SUBMIT,
	EVENT_KEY_DOWN,
	EVENT_LOST_POINTER_CAPTURE,
	EVENT_POINTER_CANCEL,
	EVENT_POINTER_DOWN,
	EVENT_POINTER_MOVE,
	EVENT_POINTER_UP,
	EVENT_VISIBILITY_CHANGE
} from "./events"
import {
	bindingKey,
	clamp,
	denormalize,
	dialOptions,
	dialPosition,
	layoutWidgets,
	normalize,
	sameValue,
	validateValue,
	widgetChoices,
	ergonomicOrder,
	TRIGGER_WIDGETS,
	FOLLOW_WIDGETS,
	triggerLabel,
	colorChannels,
	gadgetDescriptor
} from "./model"
import { propertiesDialog } from "./properties"
import { gadgetRadio, gadgetSelect, gadgetSlider, gadgetSwitch } from "./gadgets"
import { widgetPoint } from "./model"
import { playingLayout, minimumWidgetHeight } from "./layout"
import { GpuSurfaceRenderer, type WidgetVisual } from "./renderer"
import type {
	ControlBinding,
	ControlValue,
	SurfaceState,
	SurfaceWidget,
	SurfaceTrigger,
	SurfaceVisualEffects,
	VisualiserSource,
	SurfaceVisualiser,
	SurfaceMenuAction,
	SurfacePanel,
	WidgetType
} from "./types"

const largeWidget = (widget: string) =>
	widget === "envelope" ||
	widget === "visualiser" ||
	isMusicGrid(widget) ||
	widget === "relative-keys" ||
	widget === "strum" ||
	widget === "panel"

interface Entry {
	page?: number
	config: SurfaceWidget
	binding: ControlBinding
	visual: WidgetVisual
	element: HTMLElement
	update(value: ControlValue | undefined): void
	version: number
	busy: boolean
	pending?: ControlValue
	actions: ControlValue[]
	missing: boolean
	reading: boolean
	dirty: boolean
	semanticDirty: boolean
	release?(): void
}
interface Gesture {
	envelope?: { x: number; y: number; values: number[]; knob?: boolean }
	entry: Entry
	startY: number
	startValue: number
	axis: number
	pressure: number
	angle?: number
	position: number
	/** Relative response: distance from the touch to the value on each axis. */
	offset?: number[]
}
export interface SurfaceOptions {
	visualiserSources?: VisualiserSource[]
	/** Continuous quarter-note position from the shared transport; undefined when stopped. */
	beatPosition?(): number | undefined
	visualEffects?: SurfaceVisualEffects
	state: SurfaceState
	bindings: ControlBinding[]
	/** Component GUIs that can be placed as panel gadgets. */
	panels?: SurfacePanel[]
	editing?: boolean
	menuActions?(): SurfaceMenuAction[]
	toolbarHost?: HTMLElement
	addControls?: { label: string; action(): void }[]
	/** One-click population with the host's most important controls. */
	fillControls?(): void
	/** Persistent host message, e.g. controls skipped when a shared surface was opened. */
	notice?: string
	/** Copy a link that recreates this surface elsewhere; resolves to a status message. */
	share?(): Promise<string>
	/**
	 * Fill the visible window height (default). Set false inside a zoomable canvas such as
	 * the graph, where fitting to the window and zoom would feed back into the node size.
	 */
	fitHeight?: boolean
	/**
	 * Resolve with the next key press or MIDI note/CC, for assigning hardware triggers.
	 * With "cc" it resolves with the next CC of any value, for gadgets that follow a CC.
	 */
	learnTrigger?(signal: AbortSignal, kind?: "press" | "cc"): Promise<SurfaceTrigger>
	change(state: SurfaceState): void
	configurationChanged?(): void
}

/** DOM owns semantics and input; a single WebGPU canvas draws all widget faces and text. */
export class ControlSurface {
	readonly element = document.createElement("section")
	readonly canvas = document.createElement("canvas")
	private visualiserSources: VisualiserSource[]
	private visualiserFrames = new Map<string, VisualiserFrame>()
	private visualiserLastSample = -Infinity
	private background?: WidgetVisual
	private visualiserCycle?: HTMLButtonElement
	private stage = document.createElement("div")
	private viewport = document.createElement("div")
	private pageNavigation = document.createElement("div")
	private pageLabel = document.createElement("span")
	private currentPage = 0
	private pageCount = 1
	private pageHeight = 400
	private layoutMode = ""
	private layoutScale = 1
	/** Scale that gadget sizes compensate for; 1 inside a zoomable host. */
	private sizingScale = 1
	private stageLayoutWidth = 640
	private layoutToolbarScale = 1
	private layoutViewportHeight = 0
	private status = document.createElement("p")
	private abort = new AbortController()
	private previousPage = this.button("Previous page", () => this.showPage(this.currentPage - 1))
	private nextPage = this.button("Next page", () => this.showPage(this.currentPage + 1))

	private renderer?: GpuSurfaceRenderer
	private entries: Entry[] = []
	private unsubscribers: (() => void)[] = []
	private gestures = new Map<number, Gesture>()
	private pressurePointers = new Set<number>()
	private resize: ResizeObserver
	private layoutHosts = new Set<HTMLElement>()
	private intersection: IntersectionObserver
	private visible = true
	private disposed = false
	private editing = false
	private movingWidget?: SurfaceWidget
	private movingLabel = ""
	private cancelLayoutGesture?: () => void
	private frame = 0
	private wake?: () => void
	private poll = 0
	private height = 120
	private stageWidth = 640
	private pointerRect?: DOMRect
	private motion = matchMedia("(prefers-reduced-motion: reduce)")
	private recovering = false
	private xr?: { end(): Promise<void> }
	private xrSupported = false
	private enteringXR = false
	private vrButton: HTMLButtonElement
	private shareButton?: HTMLButtonElement
	private syncToolbar = () => {}
	private toolbar = document.createElement("div")
	private sourceKey = document.createElement("ul")
	private layoutStatus = document.createElement("p")
	private moveBanner = document.createElement("div")
	private settings?: ReturnType<typeof createDropdown>
	/** Layout snapshots for undo and redo while editing. */
	private undoStack: string[] = []
	private redoStack: string[] = []
	private snapshot = ""
	private undoButton!: HTMLButtonElement
	private redoButton!: HTMLButtonElement
	get isEditing(): boolean {
		return this.editing
	}
	private fill = document.createElement("div")

	constructor(private options: SurfaceOptions) {
		this.editing = options.editing ?? false
		this.visualiserSources = [
			...(options.visualiserSources ?? []),
			...options.bindings
				.filter((b) =>
					["dial", "slider", "number", "meter", "pad"].includes(b.descriptor.widget)
				)
				.map(historySource)
		]
		if (options.state.background === undefined) {
			const notes = this.visualiserSources.find((source) => source.kinds.includes("notes"))
			if (notes) {
				options.state.background = { sourceId: notes.id, kind: "notes", opacity: 0.32 }
			}
		}
		this.element.className = "control-surface nodrag nopan nowheel"
		this.element.dataset.midiScope = `surface:${options.state.id}`
		this.element.dataset.midiLabel = options.state.name
		for (const region of [this.element, this.toolbar]) {
			region.dataset.keyboardNotes = ""
			region.addEventListener(EVENT_KEY_DOWN, (event) => this.keydown(event), {
				signal: this.abort.signal
			})
		}
		this.stage.className = "cs-stage"
		this.canvas.setAttribute("aria-hidden", "true")
		this.stage.append(this.canvas)
		this.viewport.className = "cs-viewport"
		this.viewport.tabIndex = 0
		this.viewport.setAttribute("role", "region")
		this.viewport.setAttribute("aria-label", "Control gadgets")
		this.viewport.setAttribute(
			"aria-description",
			"Play notes with the musical keyboard. Press Escape from a gadget to return here; Tab moves between controls."
		)
		this.viewport.append(this.stage)
		this.pageNavigation.className = "cs-page-navigation"
		this.pageNavigation.setAttribute("role", "group")
		this.pageNavigation.setAttribute("aria-label", "Gadget pages")
		this.pageLabel.setAttribute("role", "status")
		this.pageNavigation.append(this.previousPage, this.pageLabel, this.nextPage)
		const toolbar = this.toolbar
		toolbar.className = "cs-toolbar"
		const name = document.createElement("input")
		name.setAttribute("aria-label", "Surface name")
		name.placeholder = "Surface name"
		name.className = "cs-title"
		name.maxLength = 100
		name.value = options.state.name
		name.addEventListener(
			EVENT_CHANGE,
			() => {
				const value = name.value.trim()
				if (value) {
					options.state.name = value
					this.element.dataset.midiLabel = value
					this.save()
				}
				name.value = options.state.name
			},
			{ signal: this.abort.signal }
		)
		name.addEventListener(
			EVENT_KEY_DOWN,
			(event) => {
				if (event.isComposing) {
					return
				}
				if (event.key === "Enter") {
					name.blur()
				} else if (event.key === "Escape") {
					event.preventDefault()
					event.stopPropagation()
					name.value = options.state.name
					this.returnToPlaying()
				}
			},
			{ signal: this.abort.signal }
		)
		const add = this.button("Add", () => this.addControls(add), "add")
		const arrange = this.button("Auto arrange", () => this.autoArrange(), "arrange")
		this.undoButton = this.button("Undo", () => this.undo(), "undo")
		this.redoButton = this.button("Redo", () => this.redo(), "redo")
		this.undoButton.setAttribute("aria-keyshortcuts", "Control+Z Meta+Z")
		this.redoButton.setAttribute("aria-keyshortcuts", "Control+Shift+Z Meta+Shift+Z Control+Y")
		const fillToolbar = options.fillControls
			? this.button("Auto-fill", () => options.fillControls!(), "fill")
			: undefined
		if (fillToolbar) {
			fillToolbar.title = "Fill with key controls"
			fillToolbar.setAttribute("aria-label", "Fill with key controls")
		}
		this.visualiserCycle = this.button(
			"Visualiser: Off",
			() => this.cycleVisualiser(),
			"visualiser"
		)
		this.vrButton = this.button("Enter VR", () => void this.enterXR(), "vr")
		this.vrButton.hidden = true
		if (options.share) {
			const share = this.button(
				"Share",
				() => {
					share.disabled = true
					void options.share!()
						.then((message) => (this.layoutStatus.textContent = message))
						.catch((error) => (this.status.textContent = String(error)))
						.finally(() => (share.disabled = false))
				},
				"share"
			)
			this.shareButton = share
		}
		const edit = this.button(
			this.editing ? "Done" : "Edit layout",
			() => {
				this.editing = !this.editing
				if (!this.editing) {
					this.movingWidget = undefined
					this.movingLabel = ""
				}
				this.settings?.close()
				this.syncToolbar()
				this.rebuild()
			},
			this.editing ? "done" : "edit"
		)
		edit.className = "cs-edit-toggle"
		const theme = gadgetSelect(
			"Theme",
			(["neon", "amber", "ice"] as const).map((value) => ({
				name: value[0].toUpperCase() + value.slice(1),
				value
			})),
			options.state.theme ?? "neon",
			(value) => {
				options.state.theme = value as SurfaceState["theme"]
				this.renderer?.setTheme(options.state.theme!)
				this.save()
			}
		)
		theme.host.classList.add("cs-menu-gadget", "cs-theme-setting")
		const settings = createDropdown("Surface settings", false, () => {
			for (const item of dynamicActions) {
				item.remove()
			}
			dynamicActions = []
			const actions = (options.menuActions?.() ?? []).filter(
				(action) => !action.editOnly || this.editing
			)
			let separated = false
			for (const action of actions) {
				if (action.className?.includes("device-remove") && !separated) {
					const separator = document.createElement("hr")
					separator.className = "he-dropdown-separator"
					menu.append(separator)
					dynamicActions.push(separator)
					separated = true
				}
				const item = this.button(action.label, () => {
					settings.close(true)
					action.action()
				})
				if (action.className) {
					item.className = action.className
				}
				item.prepend(menuIcon(action.icon ?? action.label))
				menu.append(item)
				dynamicActions.push(item)
			}
		})
		this.settings = settings
		settings.element.classList.add("cs-settings")
		settings.panel.classList.add("cs-settings-menu")
		const menu = settings.content
		let dynamicActions: HTMLElement[] = []
		menu.append(theme.host)
		if (options.beatPosition) {
			const beat = gadgetSwitch("Beat cues", options.state.beatCues !== false, (checked) => {
				options.state.beatCues = checked
				this.save()
			})
			beat.host.classList.add("cs-menu-gadget", "cs-beat-toggle")
			menu.append(beat.host)
		}
		this.syncToolbar = () => {
			this.label(edit, this.editing ? "Done" : "Edit layout", this.editing ? "done" : "edit")
			edit.setAttribute("aria-pressed", String(this.editing))
			edit.classList.toggle("cs-primary-action", this.editing)
			toolbar.classList.toggle("cs-toolbar-editing", this.editing)
			name.readOnly = !this.editing
			name.tabIndex = this.editing ? 0 : -1
			add.hidden = !this.editing
			arrange.hidden = !this.editing
			this.undoButton.hidden = !this.editing
			this.redoButton.hidden = !this.editing
			this.undoButton.disabled = !this.undoStack.length
			this.redoButton.disabled = !this.redoStack.length
			if (fillToolbar) {
				fillToolbar.hidden = !this.editing
			}
			if (this.visualiserCycle) {
				this.visualiserCycle.hidden = this.editing || !this.visualiserSources.length
			}
			this.vrButton.hidden = this.editing || (!this.xrSupported && !this.xr)
			if (this.shareButton) {
				this.shareButton.hidden = this.editing
			}
		}
		toolbar.append(
			name,
			this.visualiserCycle,
			this.vrButton,
			...(this.shareButton ? [this.shareButton] : []),
			add,
			arrange,
			...(fillToolbar ? [fillToolbar] : []),
			this.undoButton,
			this.redoButton,
			edit,
			settings.element
		)
		this.syncToolbar()
		void isSurfaceXRSupported().then((supported) => {
			if (this.disposed) {
				return
			}
			this.xrSupported = supported
			this.syncToolbar()
		})
		this.status.className = "cs-status"
		this.status.setAttribute("role", "status")
		;(options.toolbarHost ?? this.element).append(toolbar)
		this.sourceKey.className = "cs-source-key"
		this.sourceKey.setAttribute("aria-label", "Control sources")
		this.layoutStatus.className = "cs-sr-only"
		this.layoutStatus.setAttribute("role", "status")
		this.moveBanner.className = "cs-move-banner"
		this.moveBanner.hidden = true
		this.moveBanner.setAttribute("role", "status")
		if (options.fillControls) {
			this.fill.className = "cs-fill"
			this.fill.append(
				this.button("Fill with key controls", () => options.fillControls!(), "fill")
			)
		}
		this.element.append(
			this.moveBanner,
			this.viewport,
			this.pageNavigation,
			this.fill,
			this.status,
			this.layoutStatus,
			this.sourceKey
		)
		window.addEventListener(EVENT_RESIZE, () => this.layout(), { signal: this.abort.signal })
		this.resize = new ResizeObserver(() => this.layout())
		this.resize.observe(this.element)
		this.resize.observe(this.toolbar)
		this.intersection = new IntersectionObserver((entries) => {
			this.visible = entries.some((e) => e.isIntersecting)
			if (this.visible) {
				this.wake?.()
			} else {
				cancelAnimationFrame(this.frame)
				this.frame = 0
			}
		})
		this.intersection.observe(this.element)
		const listen = (type: string, listener: EventListener) =>
			this.stage.addEventListener(type, listener, { signal: this.abort.signal })
		listen(EVENT_POINTER_DOWN, (event) => {
			const e = event as PointerEvent
			if (
				(e.target as HTMLElement).closest("input,select,button,textarea,.cs-choice-panel")
			) {
				return
			}
			const rect = this.stage.getBoundingClientRect()
			this.pointerRect = rect
			this.stageWidth = this.stage.clientWidth || 640
			if (
				this.pointerDown(
					e.pointerId,
					((e.clientX - rect.left) * this.stageWidth) / rect.width,
					((e.clientY - rect.top) * this.height) / rect.height,
					e.shiftKey,
					this.pressure(e)
				)
			) {
				e.preventDefault()
				this.stage.setPointerCapture(e.pointerId)
				// preventDefault keeps focus where it was; a text field there would swallow note keys.
				if (!this.stage.contains(document.activeElement)) {
					this.viewport.focus({ preventScroll: true })
				}
			}
		})
		listen(EVENT_POINTER_MOVE, (event) => {
			if (!this.gestures.has((event as PointerEvent).pointerId)) {
				return
			}
			const e = event as PointerEvent,
				rect = this.pointerRect ?? this.stage.getBoundingClientRect()
			this.pointerMove(
				e.pointerId,
				((e.clientX - rect.left) * this.stageWidth) / rect.width,
				((e.clientY - rect.top) * this.height) / rect.height,
				e.shiftKey,
				this.pressure(e)
			)
		})
		for (const type of [EVENT_POINTER_UP, EVENT_POINTER_CANCEL, EVENT_LOST_POINTER_CAPTURE]) {
			listen(type, (event) => this.pointerUp((event as PointerEvent).pointerId))
		}
		window.addEventListener(EVENT_BLUR, () => this.releasePointers(), {
			signal: this.abort.signal
		})
		document.addEventListener(
			EVENT_VISIBILITY_CHANGE,
			() => {
				if (document.hidden) {
					this.releasePointers()
					cancelAnimationFrame(this.frame)
					this.frame = 0
				} else {
					this.wake?.()
				}
			},
			{ signal: this.abort.signal }
		)
		this.snapshot = this.layoutSnapshot()
		this.rebuild()
		void this.initialize()
		this.poll = window.setInterval(() => void this.refresh(), 160)
		const loop = (time: number) => {
			this.frame = 0
			if (this.disposed || !this.visible || document.hidden) {
				return
			}
			if (this.visible && !document.hidden && !this.xr && !this.enteringXR) {
				this.updateVisualisers()
			}
			if (this.layoutViewportHeight < 0 && this.element.isConnected) {
				this.layout()
			}
			if (this.renderer && this.visible && !document.hidden && !this.xr && !this.enteringXR) {
				try {
					const rect = this.stage.getBoundingClientRect()
					const width = this.stage.clientWidth || 640
					this.pointerRect = rect
					this.stageWidth = width
					const scale = rect.width / this.stageLayoutWidth || 1
					const fit = this.options.fitHeight !== false
					const playing = playingLayout(
						width,
						fit ? Math.min(rect.width || width, innerWidth) : width
					)
					const toolbarScale =
						this.toolbar.getBoundingClientRect().width / this.toolbar.offsetWidth || 1
					if (
						this.layoutMode !== `${playing.hands}:${playing.columns}` ||
						Math.abs(scale - this.layoutScale) > 0.001 ||
						Math.abs(toolbarScale - this.layoutToolbarScale) > 0.001 ||
						this.layoutViewportHeight !== innerHeight
					) {
						this.layout()
					}
					this.updateBeat()
					const visible = this.viewport.getBoundingClientRect()
					this.renderer.prepare(this.visibleVisuals(), !this.motion.matches)
					this.renderer.render(width, this.height, time / 1000, !this.motion.matches, {
						x: Math.max(0, (Math.max(0, visible.left) - rect.left) / scale),
						y: Math.max(0, (Math.max(0, visible.top) - rect.top) / scale),
						width: Math.max(
							0,
							(Math.min(innerWidth, rect.right, visible.right) -
								Math.max(0, rect.left, visible.left)) /
								scale
						),
						height: Math.max(
							0,
							(Math.min(innerHeight, rect.bottom, visible.bottom) -
								Math.max(0, rect.top, visible.top)) /
								scale
						),
						scale
					})
				} catch (error) {
					void this.gpuError(error instanceof Error ? error : new Error(String(error)))
				}
			}
			// Submit the newest pointer position before invoking engine or DOM work.
			this.flushWrites()
			if (this.visible && !document.hidden && !this.xr) {
				this.updateFeedback()
			}
			this.wake?.()
		}
		this.wake = () => {
			if (!this.frame && !this.disposed && this.visible && !document.hidden) {
				this.frame = requestAnimationFrame(loop)
			}
		}
		this.wake()
	}
	private updateBeat(): void {
		this.renderer?.setBeatPosition(
			!this.motion.matches && this.options.state.beatCues !== false
				? this.options.beatPosition?.()
				: undefined
		)
	}
	private returnToPlaying(): void {
		this.releasePointers()
		this.viewport.focus({ preventScroll: true })
		this.layoutStatus.textContent = "Ready to play"
	}

	private keydown(event: KeyboardEvent): void {
		if (event.isComposing || (event.target as HTMLElement).closest("dialog")) {
			event.stopPropagation()
			return
		}
		if (
			this.editing &&
			(event.ctrlKey || event.metaKey) &&
			!event.altKey &&
			!(event.target as HTMLElement).closest("input,textarea,[contenteditable]")
		) {
			const key = event.key.toLowerCase()
			if (
				(key === "z" && event.shiftKey) || key === "y"
					? this.redo()
					: key === "z" && this.undo()
			) {
				event.preventDefault()
				event.stopPropagation()
				return
			}
		}
		if (event.key === "Escape") {
			event.preventDefault()
			event.stopPropagation()
			if (this.movingWidget) {
				this.cancelClickMove()
				return
			}
			this.returnToPlaying()
			return
		}
		// Let unused printable note keys reach the musical keyboard. Navigation,
		// activation and keys consumed by a gadget remain local to the surface.
		if (
			event.defaultPrevented ||
			event.key.length !== 1 ||
			event.key === " " ||
			event.ctrlKey ||
			event.metaKey ||
			event.altKey
		) {
			event.stopPropagation()
		}
	}

	private button(label: string, run: () => void, icon?: string): HTMLButtonElement {
		const button = document.createElement("button")
		button.type = "button"
		this.label(button, label, icon)
		button.addEventListener(EVENT_CLICK, run, { signal: this.abort.signal })
		return button
	}
	private label(button: HTMLButtonElement, label: string, icon?: string, visible = label): void {
		const text = document.createElement("span")
		text.className = "cs-button-label"
		text.textContent = visible
		button.replaceChildren(...(icon ? [menuIcon(icon), text] : [text]))
		if (icon) {
			// Narrow toolbars show only the icon, so keep the name as a tooltip.
			button.title = label
		}
		// The visible text may be shortened; the accessible name never is.
		if (visible !== label) {
			button.setAttribute("aria-label", label)
		} else {
			button.removeAttribute("aria-label")
		}
	}
	private pressure(event: PointerEvent): number {
		const value = contactPressure(
			event.pressure,
			event.pointerType,
			this.pressurePointers.has(event.pointerId)
		)
		if (value !== undefined) {
			this.pressurePointers.add(event.pointerId)
		}
		return value ?? 1
	}
	private save() {
		const used = new Set(
			this.options.state.widgets.flatMap((w) => [
				w.key,
				...(w.yKey ? [w.yKey] : []),
				...(w.visualiser?.sourceId.startsWith("control:")
					? [w.visualiser.sourceId.slice(8)]
					: [])
			])
		)
		const backgroundSource = this.options.state.background?.sourceId
		if (backgroundSource?.startsWith("control:")) {
			used.add(backgroundSource.slice(8))
		}
		this.options.state.connections = this.options.state.connections
			.map((c) => ({
				...c,
				controlIds: c.controlIds.filter((id) => used.has(bindingKey(c.componentId, id)))
			}))
			.filter((c) => c.controlIds.length)
		const next = this.layoutSnapshot()
		if (next !== this.snapshot) {
			if (this.editing) {
				this.undoStack.push(this.snapshot)
				this.undoStack.splice(0, this.undoStack.length - 100)
				this.redoStack = []
			}
			this.snapshot = next
			this.syncToolbar()
		}
		this.options.change(structuredClone(this.options.state))
	}
	private layoutSnapshot(): string {
		const { widgets, connections } = this.options.state
		return JSON.stringify({ widgets, connections })
	}
	private restoreLayout(snapshot: string, summary: string): void {
		const { widgets, connections } = JSON.parse(snapshot) as Pick<
			SurfaceState,
			"widgets" | "connections"
		>
		this.options.state.widgets = widgets
		this.options.state.connections = connections
		this.snapshot = snapshot
		this.rebuild()
		this.save()
		this.syncToolbar()
		this.layoutStatus.textContent = summary
	}
	/** Step back through layout edits, as an editor's undo would. */
	undo(): boolean {
		if (!this.editing || !this.undoStack.length) {
			return false
		}
		const previous = this.undoStack.pop()!
		this.redoStack.push(this.snapshot)
		this.restoreLayout(previous, "Undone")
		return true
	}
	redo(): boolean {
		if (!this.editing || !this.redoStack.length) {
			return false
		}
		const next = this.redoStack.pop()!
		this.undoStack.push(this.snapshot)
		this.restoreLayout(next, "Redone")
		return true
	}
	private async initialize(): Promise<void> {
		try {
			const renderer = await GpuSurfaceRenderer.create(
				this.canvas,
				(error) => void this.gpuError(error)
			)
			if (this.disposed) {
				renderer.destroy()
				return
			}
			this.renderer = renderer
			renderer.setTheme(this.options.state.theme ?? "neon")
			if (this.options.visualEffects) {
				renderer.setVisualEffects(this.options.visualEffects)
			}
			this.element.classList.add("cs-gpu-ready")
		} catch (error) {
			if (!this.disposed) {
				this.status.textContent =
					(error as Error)?.name === "WebGpuUnavailableError" ? "" : String(error)
				this.element.classList.remove("cs-gpu-ready")
			}
		}
	}
	private async gpuError(error: Error): Promise<void> {
		if (this.recovering || this.disposed) {
			return
		}
		this.recovering = true
		this.status.textContent = error.message
		this.element.classList.remove("cs-gpu-ready")
		await this.xr?.end().catch(() => {})
		this.renderer?.destroy()
		this.renderer = undefined
		await this.initialize()
		this.recovering = false
	}
	private rebuild(): void {
		this.cancelLayoutGesture?.()
		this.releasePointers()
		this.unsubscribers.forEach((fn) => fn())
		this.unsubscribers = []
		for (const entry of this.entries) {
			entry.element.remove()
		}
		this.entries = []
		this.updateBackground()
		const bindings = new Map(this.options.bindings.map((b) => [b.key, b]))
		const configurations = this.options.state.widgets
		this.sourceKey.replaceChildren()
		const sources = new Set<string>()
		for (const config of configurations) {
			const isPanel = config.widget === "panel",
				isLabel = config.widget === "label",
				panel = isPanel ? this.options.panels?.find((p) => p.key === config.key) : undefined
			let binding = isLabel
				? {
						key: config.key,
						sourceId: "label",
						sourceLabel: "Label",
						descriptor: {
							id: config.key,
							label: "Label",
							widget: "label" as const,
							readOnly: true
						},
						read: () => undefined,
						write: () => {}
					}
				: isPanel
					? panel && {
							key: panel.key,
							sourceId: panel.sourceId,
							sourceLabel: panel.label,
							descriptor: {
								id: panel.key,
								label: panel.label,
								widget: "panel" as const,
								readOnly: true
							},
							read: () => undefined,
							write: () => {}
						}
					: config.visualiser
						? this.visualiserBinding(config.visualiser, config.key)
						: bindings.get(config.key)
			if (config.yKey && binding && bindings.has(config.yKey)) {
				const x = binding,
					y = bindings.get(config.yKey)!
				binding = {
					key: bindingKey(x.key, y.key),
					sourceId:
						(x.sourceId ?? x.sourceLabel) === (y.sourceId ?? y.sourceLabel)
							? (x.sourceId ?? x.sourceLabel)
							: bindingKey(x.sourceId ?? x.sourceLabel, y.sourceId ?? y.sourceLabel),
					sourceLabel: `${x.sourceLabel} / ${y.sourceLabel}`,
					descriptor: {
						id: "xy",
						label: `${x.descriptor.label} / ${y.descriptor.label}`,
						widget: "xy",
						min: 0,
						max: 1,
						step: 0.001
					},
					async read() {
						return [
							normalize(x.descriptor, Number(await x.read())),
							normalize(y.descriptor, Number(await y.read()))
						]
					},
					write(value) {
						const v = value as number[]
						const a = x.write(denormalize(x.descriptor, v[0]))
						const b = y.write(denormalize(y.descriptor, v[1]))
						if (a || b) {
							return Promise.all([a, b]).then(() => {})
						}
					},
					subscribe:
						x.subscribe && y.subscribe
							? (listener) => {
									const a = x.subscribe!(listener),
										b = y.subscribe!(listener)
									return () => {
										a()
										b()
									}
								}
							: undefined
				}
			}
			const unavailable = !binding || (!!config.yKey && !bindings.has(config.yKey))
			binding ??= {
				key: config.key,
				sourceLabel: "Missing component",
				descriptor: {
					id: config.key,
					label: "Unavailable control",
					widget: "display",
					readOnly: true
				},
				read: () => undefined,
				write: () => {}
			}
			binding = { ...binding, descriptor: directDescriptor(binding.descriptor) }
			const widget = isLabel
				? "label"
				: isPanel
					? "panel"
					: config.yKey
						? "xy"
						: config.widget && widgetChoices(binding.descriptor).includes(config.widget)
							? config.widget
							: choiceWidget(binding.descriptor)
			const controlLabel = binding.descriptor.label
			if (!isPanel && !unavailable) {
				binding = {
					...binding,
					descriptor: gadgetDescriptor(binding.descriptor, config, widget)
				}
			}
			const element = document.createElement("div")
			element.className = "cs-widget"
			element.classList.toggle("cs-locked", !!config.locked)
			const sourceId = binding.sourceId ?? binding.sourceLabel
			if (!isLabel && !sources.has(sourceId)) {
				sources.add(sourceId)
				const item = document.createElement("li")
				item.style.setProperty("--cs-source", sourceTheme(sourceId).cssAccent)
				item.textContent = binding.sourceLabel
				this.sourceKey.append(item)
			}
			element.dataset.sourceId = sourceId
			element.style.setProperty(
				"--cs-source",
				config.color ?? sourceTheme(sourceId).cssAccent
			)
			element.title = `${binding.sourceLabel}: ${binding.descriptor.label}`
			element.setAttribute("role", "group")
			element.setAttribute("aria-label", element.title)
			element.draggable = this.editing && !config.locked
			element.addEventListener(EVENT_DRAG_START, (event) => {
				;(event as DragEvent).dataTransfer?.setData(
					"application/x-harmoneasy-widget",
					JSON.stringify({
						surface: this.options.state.id,
						index: configurations.indexOf(config)
					})
				)
			})
			element.addEventListener(EVENT_DRAG_OVER, (event) => {
				if (
					this.editing &&
					(event as DragEvent).dataTransfer?.types.includes(
						"application/x-harmoneasy-widget"
					)
				) {
					event.preventDefault()
				}
			})
			element.addEventListener(EVENT_DROP, (event) => {
				if (!this.editing) {
					return
				}
				try {
					const payload = JSON.parse(
							(event as DragEvent).dataTransfer?.getData(
								"application/x-harmoneasy-widget"
							) || "null"
						),
						target = configurations.indexOf(config)
					if (
						payload?.surface !== this.options.state.id ||
						!Number.isInteger(payload.index) ||
						payload.index < 0 ||
						payload.index >= configurations.length
					) {
						return
					}
					event.preventDefault()
					const [moved] = configurations.splice(payload.index, 1)
					configurations.splice(target, 0, moved)
					this.rebuild()
					this.save()
					this.focusLayout(moved, "Move")
					this.layoutStatus.textContent = `Control moved to position ${target + 1} of ${configurations.length}`
				} catch {
					/* Ignore unrelated drag data. */
				}
			})
			const entry: Entry = {
				config,
				binding,
				element,
				visual: {
					key: binding.key,
					x: 0,
					y: 0,
					width: 0,
					height: 172,
					descriptor: binding.descriptor,
					widget,
					dial:
						widget === "dial" || widget === "rotation"
							? dialOptions({
									...binding.descriptor.dial,
									...config.dial,
									...(widget === "rotation" ? { mode: "rotation" as const } : {}),
									// Snapping shows its positions as ticks unless the dial sets its own.
									...(config.steps &&
									widget === "dial" &&
									!(config.dial?.ticks ?? binding.descriptor.dial?.ticks)
										? { ticks: config.steps }
										: {})
								})
							: undefined,
					color: config.color ? colorChannels(config.color) : undefined,
					sourceLabel: binding.sourceLabel,
					sourceId,
					value: binding.descriptor.defaultValue,
					unavailable
				},
				update: () => {},
				version: 0,
				busy: false,
				actions: [],
				// Panels own their state; there is no value to read.
				missing: unavailable || isPanel || isLabel,
				reading: false,
				dirty: true,
				semanticDirty: true
			}
			if (widget === "pad") {
				entry.visual.pad = new PadLight()
			}
			if (isLabel) {
				const text = document.createElement("p")
				text.className = "cs-label-gadget"
				text.textContent = binding.descriptor.label
				element.append(text)
			} else if (isPanel) {
				const host = document.createElement("div")
				host.className = "cs-panel"
				host.inert = this.editing
				if (panel) {
					this.unsubscribers.push(panel.mount(host))
				} else {
					host.textContent = "This component is not in the chain."
				}
				element.append(host)
			} else {
				const control = createDomControl(
					{
						...binding,
						descriptor: {
							...binding.descriptor,
							widget,
							dial: entry.visual.dial,
							disabled: unavailable || binding.descriptor.disabled
						}
					},
					(value, edge) => void this.write(entry, value, edge)
				)
				control.element.className = `cs-semantic cs-${widget}`
				control.element.inert = this.editing
				control.element.hidden = this.editing
				entry.release = control.release
				this.unsubscribers.push(() => control.destroy?.())
				entry.visual.relative = control.relative
				entry.visual.strum = control.strum
				entry.visual.choices = control.choices
				{
					if (widget === "dial" || widget === "rotation") {
						element.tabIndex = -1
					}
					element.addEventListener(EVENT_FOCUS_IN, () => {
						entry.visual.focused = true
					})
					element.addEventListener(EVENT_FOCUS_OUT, (event) => {
						entry.visual.focused =
							event.relatedTarget instanceof Node &&
							element.contains(event.relatedTarget)
					})
				}
				const inputs = control.element.querySelectorAll<
					HTMLInputElement | HTMLSelectElement | HTMLButtonElement
				>("input,select,button")
				entry.update = (value) => {
					control.update(value)
					for (const input of inputs) {
						input.disabled = !!(
							entry.visual.unavailable ||
							entry.binding.descriptor.disabled ||
							entry.binding.descriptor.readOnly
						)
					}
				}
				element.append(control.element)
			}
			if (config.trigger && FOLLOW_WIDGETS.includes(widget)) {
				element.dataset.trigger = [config.trigger, config.yTrigger]
					.filter((t) => t)
					.map(triggerLabel)
					.join(" / ")
			}
			if (config.trigger && TRIGGER_WIDGETS.includes(widget)) {
				element.dataset.trigger = triggerLabel(config.trigger)
				if (config.trigger.key) {
					element.setAttribute(
						"aria-keyshortcuts",
						config.trigger.key === " " ? "Space" : config.trigger.key
					)
				}
			}
			if (this.editing) {
				const widgetLabel = binding.descriptor.label
				const bar = document.createElement("div")
				bar.className = "cs-widget-bar"
				const isMovingSource = this.movingWidget === config
				const drag = this.button("", () => {
					if (this.movingWidget === config) {
						this.cancelClickMove()
					} else {
						this.startClickMove(config, widgetLabel)
					}
				})
				drag.className = "cs-widget-action cs-widget-move"
				drag.append(menuIcon(isMovingSource ? "cancel" : "move"))
				drag.title = isMovingSource
					? `Cancel moving ${widgetLabel}`
					: `Move ${widgetLabel} (drag or click to place)`
				drag.setAttribute(
					"aria-label",
					isMovingSource ? `Cancel moving ${widgetLabel}` : `Move ${widgetLabel}`
				)
				drag.setAttribute("aria-pressed", String(isMovingSource))
				drag.setAttribute(
					"aria-description",
					"Drag to reorder, or click to pick up and place with 2 clicks."
				)

				const widgetMenu = createDropdown(
					`${widgetLabel} options`,
					false,
					undefined,
					"more"
				)
				widgetMenu.element.classList.add("cs-widget-menu")
				widgetMenu.trigger.classList.add("cs-widget-action")
				widgetMenu.panel.classList.add("cs-widget-menu-panel")
				this.unsubscribers.push(() => widgetMenu.destroy())
				const menuItems = widgetMenu.content

				const styleChoices: WidgetType[] = isPanel
					? ["panel"]
					: config.yKey
						? ["xy"]
						: widgetChoices(binding.descriptor)

				const currentIndex = configurations.indexOf(config)
				const move = (offset: number) => {
					const i = configurations.indexOf(config),
						j = i + offset
					if (j < 0 || j >= configurations.length) {
						return
					}
					widgetMenu.close()
					;[configurations[i], configurations[j]] = [configurations[j], configurations[i]]
					delete config.column
					this.rebuild()
					this.save()
					this.focusLayout(config, "options")
					this.layoutStatus.textContent = `${widgetLabel} moved to position ${j + 1} of ${configurations.length}`
				}
				const menuAction = (
					label: string,
					ariaLabel: string,
					iconName: string,
					action: () => void,
					className?: string
				) => {
					const item = this.button(label, action, iconName)
					item.setAttribute("aria-label", ariaLabel)
					if (className) {
						item.className = className
					}
					return item
				}

				const propertiesBtn = menuAction(
					"Properties…",
					`Properties of ${widgetLabel}`,
					"properties",
					() => {
						widgetMenu.close()
						this.propertiesDialog(entry, controlLabel, styleChoices)
					}
				)
				const duplicateBtn = menuAction(
					"Duplicate",
					`Duplicate ${widgetLabel}`,
					"clone",
					() => {
						widgetMenu.close()
						// The copy shares the control; hardware triggers stay with the original.
						const copy: SurfaceWidget = structuredClone(config)
						delete copy.column
						delete copy.locked
						delete copy.trigger
						delete copy.yTrigger
						if (copy.visualiser) {
							copy.key = `visualiser:${crypto.randomUUID()}`
						}
						configurations.splice(configurations.indexOf(config) + 1, 0, copy)
						this.rebuild()
						this.save()
						this.focusLayout(copy, "options")
						this.layoutStatus.textContent = `${widgetLabel} duplicated`
					}
				)
				duplicateBtn.disabled = isPanel || configurations.length >= 2048
				menuItems.append(propertiesBtn, duplicateBtn)

				const earlierBtn = menuAction(
					"Move earlier",
					`Move earlier ${widgetLabel}`,
					"earlier",
					() => move(-1)
				)
				earlierBtn.disabled = currentIndex <= 0
				const laterBtn = menuAction(
					"Move later",
					`Move later ${widgetLabel}`,
					"later",
					() => move(1)
				)
				laterBtn.disabled = currentIndex >= configurations.length - 1
				const rotateBtn = menuAction(
					config.rotation ? `Rotate (${config.rotation}°)` : "Rotate 90°",
					`Rotate ${widgetLabel}`,
					"rotate",
					() => {
						config.rotation = (((config.rotation ?? 0) + 90) %
							360) as SurfaceWidget["rotation"]
						widgetMenu.close(true)
						this.layout()
						this.save()
						this.layoutStatus.textContent = `${widgetLabel} rotated to ${config.rotation} degrees`
					}
				)
				const resizeMenuBtn = menuAction(
					"Resize…",
					`Resize options for ${widgetLabel}`,
					"resize",
					() => {
						widgetMenu.close()
						this.resizeDialog(entry)
					}
				)
				menuItems.append(earlierBtn, laterBtn, rotateBtn, resizeMenuBtn)
				if (config.locked) {
					for (const item of [earlierBtn, laterBtn, rotateBtn, resizeMenuBtn]) {
						item.disabled = true
					}
				}

				if (this.options.learnTrigger && TRIGGER_WIDGETS.includes(widget)) {
					menuItems.append(
						menuAction("Assign trigger…", `Trigger ${widgetLabel}`, "trigger", () => {
							widgetMenu.close()
							this.triggerDialog(entry)
						})
					)
				} else if (this.options.learnTrigger && FOLLOW_WIDGETS.includes(widget)) {
					menuItems.append(
						menuAction(
							"MIDI / Key control…",
							`Control ${widgetLabel}`,
							"trigger",
							() => {
								widgetMenu.close()
								this.followDialog(entry)
							}
						)
					)
				}

				const separator = document.createElement("hr")
				separator.className = "he-dropdown-separator"
				const removeBtn = menuAction(
					"Remove",
					`Remove ${widgetLabel}`,
					"delete",
					() => {
						widgetMenu.close()
						const index = configurations.indexOf(config)
						configurations.splice(index, 1)
						this.rebuild()
						this.save()
						const next = configurations[Math.min(index, configurations.length - 1)]
						if (next) {
							this.focusLayout(next, "options")
						} else {
							this.toolbar
								.querySelector<HTMLButtonElement>("button:not([hidden])")
								?.focus()
						}
						this.layoutStatus.textContent = `${widgetLabel} removed`
					},
					"device-remove"
				)
				removeBtn.disabled = !!config.locked
				menuItems.append(separator, removeBtn)

				const resize = this.button("Resize", () => this.resizeDialog(entry))
				resize.classList.add("cs-resize-handle")
				resize.title = `Drag to resize ${widgetLabel}; click for dimensions`
				resize.innerHTML =
					'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 20 20 8M13 20l7-7M18 20l2-2"/></svg>'
				resize.setAttribute("aria-label", `Resize ${widgetLabel}`)
				resize.setAttribute(
					"aria-description",
					"Drag to resize. Left and right change width; up and down change height."
				)
				resize.addEventListener(EVENT_KEY_DOWN, (event) => {
					if (!this.editing || !resize.isConnected) {
						return
					}
					if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
						return
					}
					event.preventDefault()
					this.resizeWidget(
						entry,
						(config.span ?? (largeWidget(widget) ? 2 : 1)) +
							(event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0),
						this.preferredHeight(entry) +
							(event.key === "ArrowDown" ? 24 : event.key === "ArrowUp" ? -24 : 0)
					)
					this.save()
				})
				const size = document.createElement("output")
				size.className = "cs-widget-size"
				size.setAttribute("aria-hidden", "true")
				if (config.locked) {
					// Locked gadgets keep their place; unlock them from Properties.
					const lock = document.createElement("span")
					lock.className = "cs-widget-lock"
					lock.title = `${widgetLabel} is locked`
					lock.setAttribute("role", "img")
					lock.setAttribute("aria-label", lock.title)
					lock.append(menuIcon("lock"))
					bar.append(lock, widgetMenu.element)
					element.append(bar, size)
				} else {
					this.layoutHandle(drag, entry, false)
					this.layoutHandle(resize, entry, true)
					bar.append(drag, widgetMenu.element)
					element.append(bar, size, resize)
				}
				if (this.movingWidget) {
					if (isMovingSource) {
						element.classList.add("cs-moving-source")
					} else {
						element.classList.add("cs-move-destination")
						const overlay = document.createElement("div")
						overlay.className = "cs-move-overlay"
						const placeBefore = this.button("Place before", () =>
							this.placeClickMove(config, false)
						)
						placeBefore.className = "cs-move-slot cs-move-slot-before"
						placeBefore.setAttribute(
							"aria-label",
							`Place ${this.movingLabel} before ${widgetLabel}`
						)
						const placeAfter = this.button("Place after", () =>
							this.placeClickMove(config, true)
						)
						placeAfter.className = "cs-move-slot cs-move-slot-after"
						placeAfter.setAttribute(
							"aria-label",
							`Place ${this.movingLabel} after ${widgetLabel}`
						)
						overlay.append(placeBefore, placeAfter)
						element.append(overlay)
					}
				}
			}
			this.entries.push(entry)
			this.stage.append(element)
			this.unsubscribers.push(
				binding.subscribe?.(() => {
					entry.dirty = true
				}) ?? (() => {})
			)
		}
		if (this.movingWidget && (!this.editing || !configurations.includes(this.movingWidget))) {
			this.movingWidget = undefined
			this.movingLabel = ""
		}
		this.element.classList.toggle("cs-editing", this.editing)
		this.element.classList.toggle("cs-moving", Boolean(this.movingWidget))
		this.renderMoveBanner()
		this.status.textContent = this.entries.length
			? (this.options.notice ?? "")
			: this.options.fillControls
				? "Fill this surface with the chain’s key controls, or click or drag a component’s Controls connector here."
				: "Click or drag a component’s Controls connector here to choose controls."
		this.fill.hidden = !!this.entries.length || !this.options.fillControls
		this.layout()
		void this.refresh()
	}
	/** TouchOSC-style inspector for the gadget's name, colour and behaviour. */
	private propertiesDialog(entry: Entry, controlLabel: string, styles: WidgetType[]): void {
		if (!this.editing || this.disposed) {
			return
		}
		const config = entry.config
		let restyled = false
		const dialog = propertiesDialog({
			config,
			widget: entry.visual.widget,
			styles,
			restyle: (widget) => {
				config.widget = widget
				this.rebuild()
				this.save()
				this.layoutStatus.textContent = `${entry.binding.descriptor.label} is now a ${widget}`
				// Behaviour options depend on the style, so reopen the inspector for it.
				restyled = true
				dialog.close()
			},
			controlLabel,
			componentColor: sourceTheme(entry.visual.sourceId ?? entry.visual.sourceLabel)
				.cssAccent,
			signal: this.abort.signal,
			change: (summary) => {
				this.rebuild()
				this.save()
				this.layoutStatus.textContent = summary
			},
			closed: () => {
				const next = this.entries.find((item) => item.config === config)
				if (restyled && next && this.editing) {
					this.propertiesDialog(next, controlLabel, styles)
				} else {
					this.focusLayout(config, "options")
				}
			}
		})
		document.body.append(dialog)
		dialog.showModal()
	}
	private resizeDialog(entry: Entry): void {
		if (!this.editing || this.disposed) {
			return
		}
		const dialog = document.createElement("dialog"),
			form = document.createElement("form"),
			heading = document.createElement("h3")
		dialog.className = "cs-size-dialog"
		dialog.addEventListener(EVENT_KEY_DOWN, (event) => event.stopPropagation())
		dialog.setAttribute("aria-label", `${entry.binding.descriptor.label} size`)
		heading.textContent = `Resize ${entry.binding.descriptor.label}`
		const columns = playingLayout(
			this.stage.clientWidth || 640,
			this.stage.getBoundingClientRect().width || 640
		).columns
		// Direct one-click choices: radio groups for counts, a slider with − / + for height.
		const width = gadgetRadio(
			"Width in columns",
			Array.from({ length: columns }, (_, i) => ({
				name: String(i + 1),
				value: String(i + 1)
			})),
			String(entry.config.span ?? (largeWidget(entry.visual.widget) ? 2 : 1))
		)
		const minimum = Math.ceil(minimumWidgetHeight(entry.visual.widget))
		const height = gadgetSlider("Height in pixels", {
			min: minimum,
			max: 720,
			step: 1,
			value: this.preferredHeight(entry),
			unit: "px"
		})
		const column = gadgetRadio(
			"Preferred column",
			[
				{ name: "Auto", value: "" },
				...Array.from({ length: columns }, (_, i) => ({
					name: String(i + 1),
					value: String(i)
				}))
			],
			entry.config.column === undefined ? "" : String(entry.config.column)
		)
		width.host.classList.add("cs-size-choices")
		column.host.classList.add("cs-size-choices")
		const apply = document.createElement("button")
		apply.type = "submit"
		apply.textContent = "Apply size"
		apply.className = "cs-primary-action"
		form.append(
			width.host,
			height.host,
			column.host,
			apply,
			this.button("Cancel", () => dialog.close())
		)
		form.addEventListener(EVENT_SUBMIT, (event) => {
			event.preventDefault()
			if (!form.reportValidity()) {
				return
			}
			this.resizeWidget(entry, Number(width.value()), height.value())
			if (column.value() === "") {
				delete entry.config.column
			} else {
				entry.config.column = Number(column.value())
			}
			this.layout()
			this.save()
			dialog.close()
		})
		dialog.append(heading, form)
		document.body.append(dialog)
		dialog.addEventListener(
			EVENT_CLOSE,
			() => {
				dialog.remove()
				this.focusLayout(entry.config, "Resize")
			},
			{ once: true }
		)
		this.abort.signal.addEventListener(EVENT_ABORT, () => dialog.close(), { once: true })
		dialog.showModal()
	}
	/** Assign the key or MIDI message that plays this gadget from hardware such as Cosmo Dots. */
	private triggerDialog(entry: Entry): void {
		if (!this.editing || this.disposed || !this.options.learnTrigger) {
			return
		}
		const label = entry.binding.descriptor.label
		const dialog = document.createElement("dialog"),
			heading = document.createElement("h3"),
			help = document.createElement("p"),
			current = document.createElement("p"),
			actions = document.createElement("div")
		dialog.className = "cs-size-dialog cs-trigger-dialog"
		dialog.setAttribute("aria-label", `${label} trigger`)
		heading.textContent = `Trigger ${label}`
		help.textContent =
			"Choose Learn, then press a key, a Cosmo Dot or a MIDI pad, key or button. That input then plays this gadget only and no longer plays notes."
		current.setAttribute("role", "status")
		let learning: AbortController | undefined,
			changed = false
		const learn = this.button(
			"Learn",
			() => {
				learning?.abort()
				const controller = (learning = new AbortController())
				show("Waiting for a key or MIDI message…")
				learn.disabled = true
				this.options.learnTrigger!(controller.signal)
					.then((trigger) => {
						if (controller.signal.aborted) {
							return
						}
						// A key and a MIDI message can both trigger the same gadget.
						entry.config.trigger = { ...entry.config.trigger, ...trigger }
						changed = true
						this.save()
						show()
						this.layoutStatus.textContent = `${label} triggered by ${triggerLabel(entry.config.trigger)}`
					})
					.catch(() => {
						if (!controller.signal.aborted) {
							show()
						}
					})
					.finally(() => {
						learn.disabled = false
					})
			},
			"record"
		)
		const clear = this.button(
			"Clear",
			() => {
				learning?.abort()
				delete entry.config.trigger
				changed = true
				this.save()
				show()
				this.layoutStatus.textContent = `${label} trigger cleared`
			},
			"off"
		)
		const show = (message?: string) => {
			current.textContent =
				message ?? (triggerLabel(entry.config.trigger) || "No trigger assigned")
			clear.disabled = !entry.config.trigger
		}
		actions.className = "cs-trigger-actions"
		actions.append(
			learn,
			clear,
			this.button("Done", () => dialog.close())
		)
		show()
		dialog.append(heading, help, current, actions)
		document.body.append(dialog)
		dialog.addEventListener(
			EVENT_CLOSE,
			() => {
				learning?.abort()
				dialog.remove()
				if (changed) {
					this.rebuild()
				}
				this.focusLayout(entry.config, "Trigger")
			},
			{ once: true }
		)
		this.abort.signal.addEventListener(EVENT_ABORT, () => dialog.close(), { once: true })
		dialog.showModal()
	}
	/** Assign the MIDI CC (one per axis of an XY pad) that a continuous gadget follows. */
	private followDialog(entry: Entry): void {
		if (!this.editing || this.disposed || !this.options.learnTrigger) {
			return
		}
		const label = entry.binding.descriptor.label
		const axes: ["trigger" | "yTrigger", string][] = entry.config.yKey
			? [
					["trigger", "X"],
					["yTrigger", "Y"]
				]
			: [["trigger", ""]]
		const dialog = document.createElement("dialog"),
			heading = document.createElement("h3"),
			help = document.createElement("p"),
			current = document.createElement("p"),
			actions = document.createElement("div")
		dialog.className = "cs-size-dialog cs-trigger-dialog"
		dialog.setAttribute("aria-label", `${label} control`)
		heading.textContent = `Control ${label}`
		help.textContent =
			"Choose Learn, then move a knob, fader, stick, phone or any input that sends MIDI CC. Its value then moves this gadget."
		current.setAttribute("role", "status")
		let learning: AbortController | undefined,
			changed = false
		const learns = axes.map(([field, axis]) => {
			const learn = this.button(
				axis ? `Learn ${axis}` : "Learn",
				() => {
					learning?.abort()
					const controller = (learning = new AbortController())
					show("Waiting for a MIDI CC…")
					learns.forEach((button) => (button.disabled = true))
					this.options.learnTrigger!(controller.signal, "cc")
						.then((trigger) => {
							if (controller.signal.aborted || !trigger.midi) {
								return
							}
							entry.config[field] = { midi: trigger.midi }
							changed = true
							this.save()
							show()
							this.layoutStatus.textContent = `${label} follows ${describe()}`
						})
						.catch(() => {
							if (!controller.signal.aborted) {
								show()
							}
						})
						.finally(() => {
							learns.forEach((button) => (button.disabled = false))
						})
				},
				"record"
			)
			return learn
		})
		const describe = () =>
			axes
				.filter(([field]) => entry.config[field])
				.map(
					([field, axis]) =>
						`${axis ? `${axis}: ` : ""}${triggerLabel(entry.config[field])}`
				)
				.join(" · ")
		const clear = this.button(
			"Clear",
			() => {
				learning?.abort()
				delete entry.config.trigger
				delete entry.config.yTrigger
				changed = true
				this.save()
				show()
				this.layoutStatus.textContent = `${label} control cleared`
			},
			"off"
		)
		const show = (message?: string) => {
			current.textContent = message ?? (describe() || "No control assigned")
			clear.disabled = !entry.config.trigger && !entry.config.yTrigger
		}
		actions.className = "cs-trigger-actions"
		actions.append(
			...learns,
			clear,
			this.button("Done", () => dialog.close())
		)
		show()
		dialog.append(heading, help, current, actions)
		document.body.append(dialog)
		dialog.addEventListener(
			EVENT_CLOSE,
			() => {
				learning?.abort()
				dialog.remove()
				if (changed) {
					this.rebuild()
				}
				this.focusLayout(entry.config, "Control")
			},
			{ once: true }
		)
		this.abort.signal.addEventListener(EVENT_ABORT, () => dialog.close(), {
			once: true
		})
		dialog.showModal()
	}
	/**
	 * Play a gadget from its hardware trigger with the same feedback as a click.
	 * Returns false when this surface has no available gadget for the key.
	 */
	trigger(key: string, pressed: boolean): boolean {
		const entry = this.entries.find((e) => e.config.key === key && !e.config.yKey)
		if (!entry || entry.visual.unavailable || !TRIGGER_WIDGETS.includes(entry.visual.widget)) {
			return false
		}
		const d = entry.binding.descriptor
		if (entry.visual.widget === "pad") {
			entry.visual.active = pressed
			void this.write(entry, denormalize(d, pressed ? 1 : 0), true)
		} else if (pressed) {
			entry.visual.active = true
			void this.write(
				entry,
				entry.visual.widget === "button"
					? (d.defaultValue ?? 1)
					: entry.config.momentary || !entry.visual.value
			)
		} else {
			entry.visual.active = false
			if (entry.visual.widget === "toggle" && entry.config.momentary) {
				void this.write(entry, false)
			}
		}
		return true
	}
	/**
	 * Move a continuous gadget from an assigned CC; position is 0..1 along the axis.
	 * Returns false when this surface has no available gadget for the key.
	 */
	follow(key: string, axis: "x" | "y", position: number): boolean {
		const entry = this.entries.find((e) => e.config.key === key)
		if (!entry || entry.visual.unavailable || !FOLLOW_WIDGETS.includes(entry.visual.widget)) {
			return false
		}
		if (entry.visual.widget === "xy") {
			const [x, y] = Array.isArray(entry.visual.value) ? entry.visual.value : [0, 0]
			this.write(entry, axis === "x" ? [position, y] : [x, position])
		} else {
			this.write(entry, denormalize(entry.binding.descriptor, position))
		}
		return true
	}
	private focusLayout(config: SurfaceWidget, action: string): void {
		const entry = this.entries.find((item) => item.config === config)
		if (!entry) {
			return
		}
		this.showPage(entry.page ?? 0)
		const targetLabel =
			action === "options"
				? `${entry.binding.descriptor.label} options`
				: `${action} ${entry.binding.descriptor.label}`
		const button = Array.from(entry.element.querySelectorAll<HTMLButtonElement>("button")).find(
			(button) => button.getAttribute("aria-label") === targetLabel
		)
		button?.focus({ preventScroll: true })
	}
	private resizeWidget(entry: Entry, span: number, height: number): void {
		if (!this.editing || this.disposed) {
			return
		}
		entry.config.span = Math.max(
			1,
			Math.min(
				playingLayout(
					this.stage.clientWidth || 640,
					this.stage.getBoundingClientRect().width || 640
				).columns,
				Math.round(span)
			)
		)
		entry.config.height = Math.max(
			Math.ceil(minimumWidgetHeight(entry.visual.widget)),
			Math.min(720, Math.round(height))
		)
		this.layout()
		this.layoutStatus.textContent = `${entry.binding.descriptor.label}: width ${entry.config.span}, height ${entry.config.height} pixels`
	}
	private renderMoveBanner(): void {
		if (!this.editing || !this.movingWidget) {
			this.moveBanner.hidden = true
			this.moveBanner.replaceChildren()
			return
		}
		const text = document.createElement("span")
		const step = document.createElement("span")
		step.className = "cs-move-banner-step"
		step.textContent = "Step 2 of 2"
		text.append(
			step,
			`Moving ${this.movingLabel} — choose “Place before” or “Place after” on a highlighted control, or press Escape to cancel.`
		)
		const cancel = this.button("Cancel move", () => this.cancelClickMove())
		this.moveBanner.replaceChildren(text, cancel)
		this.moveBanner.hidden = false
	}
	private startClickMove(config: SurfaceWidget, label: string): void {
		if (!this.editing) {
			return
		}
		this.movingWidget = config
		this.movingLabel = label
		this.rebuild()
		this.layoutStatus.textContent = `Moving ${label}. Choose Place before or Place after on any highlighted control, or press Escape to cancel.`
		const firstDestination = this.stage.querySelector<HTMLButtonElement>(".cs-move-slot")
		firstDestination?.focus()
	}
	private cancelClickMove(): void {
		const previous = this.movingWidget
		const label = this.movingLabel
		this.movingWidget = undefined
		this.movingLabel = ""
		this.rebuild()
		if (previous) {
			this.focusLayout(previous, "Move")
		}
		if (label) {
			this.layoutStatus.textContent = `Cancelled moving ${label}.`
		}
	}
	private placeClickMove(target: SurfaceWidget, after: boolean): void {
		const moving = this.movingWidget
		const label = this.movingLabel
		if (!moving || moving === target) {
			this.cancelClickMove()
			return
		}
		const widgets = this.options.state.widgets
		const from = widgets.indexOf(moving)
		if (from < 0) {
			this.cancelClickMove()
			return
		}
		widgets.splice(from, 1)
		const targetIndex = widgets.indexOf(target)
		if (targetIndex < 0) {
			widgets.splice(from, 0, moving)
			this.cancelClickMove()
			return
		}
		const to = targetIndex + (after ? 1 : 0)
		if (target.column !== undefined) {
			moving.column = target.column
		} else {
			delete moving.column
		}
		widgets.splice(to, 0, moving)
		this.movingWidget = undefined
		this.movingLabel = ""
		this.rebuild()
		this.save()
		this.focusLayout(moving, "Move")
		this.layoutStatus.textContent = `${label} moved to position ${to + 1} of ${widgets.length}`
	}
	private layoutHandle(handle: HTMLButtonElement, entry: Entry, resizing: boolean): void {
		handle.classList.add("cs-layout-handle")
		let moved = false,
			skipClick = false
		handle.addEventListener(
			EVENT_CLICK,
			(event) => {
				if (skipClick) {
					event.preventDefault()
					event.stopImmediatePropagation()
					skipClick = false
				}
			},
			{ capture: true }
		)
		handle.addEventListener(EVENT_KEY_DOWN, () => {
			skipClick = false
		})
		let start:
			| {
					id: number
					x: number
					y: number
					span: number
					height: number
					scale: number
					savedSpan?: number
					savedHeight?: number
			  }
			| undefined
		handle.addEventListener(EVENT_POINTER_DOWN, (event) => {
			if (!this.editing || !handle.isConnected || event.button !== 0 || start) {
				return
			}
			this.cancelLayoutGesture?.()
			event.preventDefault()
			event.stopPropagation()
			handle.focus()
			moved = false
			skipClick = false
			handle.setPointerCapture(event.pointerId)
			start = {
				id: event.pointerId,
				x: event.clientX,
				y: event.clientY,
				span: entry.config.span ?? (largeWidget(entry.visual.widget) ? 2 : 1),
				height: this.preferredHeight(entry),
				savedSpan: entry.config.span,
				savedHeight: entry.config.height,
				scale: this.layoutScale
			}
			this.cancelLayoutGesture = cancel
		})
		handle.addEventListener(EVENT_POINTER_MOVE, (event) => {
			if (!this.editing || !start || event.pointerId !== start.id) {
				return
			}
			moved ||= Math.hypot(event.clientX - start.x, event.clientY - start.y) > 3
			if (moved && this.movingWidget) {
				this.movingWidget = undefined
				this.movingLabel = ""
				this.element.classList.remove("cs-moving")
				this.renderMoveBanner()
			}
			event.stopPropagation()
			if (resizing) {
				const width = this.stage.clientWidth || 640,
					profile = playingLayout(
						width,
						this.stage.getBoundingClientRect().width || width
					),
					cell = (width - profile.gutter) / profile.columns
				this.resizeWidget(
					entry,
					start.span + (event.clientX - start.x) / (cell * start.scale),
					start.height + (event.clientY - start.y) / start.scale
				)
			} else {
				let closest: Entry | undefined,
					distance = Infinity
				for (const target of this.entries) {
					if (target === entry || target.page !== this.currentPage) {
						continue
					}
					const rect = target.element.getBoundingClientRect(),
						next = Math.hypot(
							event.clientX - rect.left - rect.width / 2,
							event.clientY - rect.top - rect.height / 2
						)
					if (next < distance) {
						distance = next
						closest = target
					}
				}
				this.entries.forEach((target) =>
					target.element.classList.toggle("cs-drop-target", target === closest)
				)
			}
		})
		const finish = (
			event: Pick<PointerEvent, "pointerId" | "type" | "clientX" | "clientY">
		) => {
			if (!start || event.pointerId !== start.id) {
				return
			}
			const initial = start
			start = undefined
			if (this.cancelLayoutGesture === cancel) {
				this.cancelLayoutGesture = undefined
			}
			skipClick = moved
			if (event.type === EVENT_POINTER_UP) {
				if (!resizing && moved) {
					const target = this.entries.find((candidate) =>
						candidate.element.classList.contains("cs-drop-target")
					)
					const stage = this.stage.getBoundingClientRect(),
						width = this.stage.clientWidth || 640,
						profile = playingLayout(width, stage.width || width),
						columns = profile.columns,
						px = ((event.clientX - stage.left) / stage.width) * width
					entry.config.column = Math.max(
						0,
						Math.min(
							columns - 1,
							Math.floor(
								(px -
									(profile.hands === 2 && px > width / 2 ? profile.gutter : 0)) /
									((width - profile.gutter) / columns)
							)
						)
					)
					if (target && target !== entry) {
						const widgets = this.options.state.widgets,
							from = widgets.indexOf(entry.config)
						widgets.splice(from, 1)
						const targetRect = target.element.getBoundingClientRect()
						const to =
							widgets.indexOf(target.config) +
							(event.clientY >= targetRect.top + targetRect.height / 2 ? 1 : 0)
						widgets.splice(to, 0, entry.config)
						this.rebuild()
						this.focusLayout(entry.config, "Move")
						this.layoutStatus.textContent = `${entry.binding.descriptor.label} moved to position ${to + 1} of ${widgets.length}`
					} else {
						this.layout()
						this.layoutStatus.textContent = `${entry.binding.descriptor.label} moved to column ${entry.config.column + 1}`
					}
				}
				this.save()
			} else if (resizing) {
				if (initial.savedSpan === undefined) {
					delete entry.config.span
				} else {
					entry.config.span = initial.savedSpan
				}
				if (initial.savedHeight === undefined) {
					delete entry.config.height
				} else {
					entry.config.height = initial.savedHeight
				}
				this.layout()
			}
			this.entries.forEach((candidate) =>
				candidate.element.classList.remove("cs-drop-target")
			)
		}
		const cancel = () => {
			if (!start) {
				return
			}
			const pointerId = start.id
			finish({ pointerId, type: EVENT_POINTER_CANCEL, clientX: 0, clientY: 0 })
			if (handle.hasPointerCapture?.(pointerId)) {
				handle.releasePointerCapture(pointerId)
			}
		}
		for (const name of [EVENT_POINTER_UP, EVENT_POINTER_CANCEL, EVENT_LOST_POINTER_CAPTURE]) {
			handle.addEventListener(name, (event) => finish(event as PointerEvent))
		}
	}
	private preferredHeight(entry: Entry): number {
		if (
			entry.config.height === undefined &&
			["text", "number", "color", "display", "meter"].includes(entry.visual.widget)
		) {
			return minimumWidgetHeight(entry.visual.widget)
		}
		return (
			entry.config.height ??
			(isMusicGrid(entry.visual.widget)
				? Math.max(
						250,
						musicOptions(entry.visual.widget, entry.binding.descriptor.music).pitches
							.length *
							24 +
							46
					)
				: entry.visual.widget === "envelope"
					? 360
					: largeWidget(entry.visual.widget)
						? 280
						: 172)
		)
	}
	private layoutItems() {
		return this.entries.map((e) => ({
			...e.config,
			sourceId: e.binding.sourceId ?? e.binding.sourceLabel,
			group: e.binding.descriptor.group,
			widget: e.visual.widget,
			flexible: !this.editing && e.config.height === undefined,
			span: e.config.span ?? (largeWidget(e.visual.widget) ? 2 : 1),
			// Editing needs an action row, its navigation and a separate resize grip. Keep the
			// saved playing size, so even a 44px gadget can always be resized again.
			height: this.editing
				? Math.max(this.preferredHeight(e), 4 + 154 / this.sizingScale)
				: this.preferredHeight(e)
		}))
	}
	private autoArrange(): void {
		const order = ergonomicOrder(
			this.layoutItems(),
			this.stage.clientWidth || 640,
			Math.min(this.stage.getBoundingClientRect().width || 640, innerWidth),
			this.pageHeight
		)
		this.options.state.widgets = order.map((index) => this.entries[index].config)
		this.options.state.widgets.forEach((widget) => {
			delete widget.column
		})
		this.rebuild()
		this.save()
		this.layoutStatus.textContent =
			"Layout arranged to reduce empty space and keep related controls together"
	}
	private layout(): void {
		// Detached, the stage would measure the whole window and stretch every gadget for a
		// frame. Keep the last page height; the frame loop measures again once attached.
		const attached = this.element.isConnected,
			fit = this.options.fitHeight !== false
		this.pointerRect = undefined
		// Without fitting, sizes are in the host's own units so zooming never resizes gadgets.
		const width = this.stage.clientWidth || 640,
			screenWidth = fit
				? Math.min(this.stage.getBoundingClientRect().width || width, innerWidth)
				: width,
			profile = playingLayout(width, screenWidth)
		const mode = `${profile.hands}:${profile.columns}`
		this.layoutMode = mode
		this.element.dataset.hands = String(profile.hands)
		const stageRect = this.stage.getBoundingClientRect()
		this.stageLayoutWidth = parseFloat(getComputedStyle(this.stage).width) || width
		this.layoutScale = stageRect.width / this.stageLayoutWidth || 1
		const scale = fit ? this.layoutScale : 1
		this.sizingScale = scale
		this.layoutToolbarScale =
			this.toolbar.getBoundingClientRect().width / this.toolbar.offsetWidth || 1
		const toolbarScale = fit ? this.layoutToolbarScale : 1
		this.layoutViewportHeight = attached ? innerHeight : -1
		this.element.style.setProperty("--cs-target", `${44 / scale}px`)
		this.element.style.setProperty("--cs-gap", `${11 / scale}px`)
		this.element.style.setProperty("--cs-pager", `${55 / scale}px`)
		this.toolbar.style.setProperty("--cs-target", `${44 / toolbarScale}px`)
		this.toolbar.style.setProperty("--cs-gap", `${11 / toolbarScale}px`)
		// Measure the actual footer and panel boundary instead of discarding a
		// percentage of the display. Explicitly bounded hosts can be smaller than it.
		// A fixed overlay already covers the page, so the body's footer padding does not apply.
		const bodyStyle = getComputedStyle(document.body)
		let bottom = innerHeight,
			overlay = false
		for (let host = this.element.parentElement; host; host = host.parentElement) {
			const style = getComputedStyle(host)
			overlay ||= style.position === "fixed"
			if (
				[style.overflowY, style.overflow].some((value) =>
					["hidden", "clip", "auto", "scroll"].includes(value)
				)
			) {
				const rect = host.getBoundingClientRect()
				if (rect.height > 0) {
					const hostScale = rect.width / host.offsetWidth || 1
					bottom = Math.min(
						bottom,
						rect.bottom -
							((parseFloat(style.paddingBottom) || 0) +
								(parseFloat(style.borderBottomWidth) || 0)) *
								hostScale
					)
					if (!this.layoutHosts.has(host)) {
						this.layoutHosts.add(host)
						this.resize.observe(host)
					}
				}
			}
		}
		if (!overlay) {
			bottom -=
				(parseFloat(bodyStyle.paddingBottom) || 0) +
				(parseFloat(bodyStyle.marginBottom) || 0)
		}
		this.pageNavigation.hidden = false
		const footer = this.pageNavigation.getBoundingClientRect().height || 44
		const padding = parseFloat(getComputedStyle(this.element).paddingBottom) || 0
		const keyHeight = this.sourceKey.getBoundingClientRect().height
		const statusHeight = this.status.getBoundingClientRect().height
		if (!fit) {
			this.pageHeight = Infinity
		} else if (attached) {
			this.pageHeight = Math.max(
				1,
				(bottom -
					Math.max(0, stageRect.top) -
					padding * scale -
					keyHeight -
					(keyHeight ? 8 * scale : 0) -
					statusHeight -
					(statusHeight ? 6 * scale : 0)) /
					scale
			)
		}
		const widgets = this.layoutItems()
		let pageHeight = this.pageHeight
		let layout = layoutWidgets(widgets, width, screenWidth, pageHeight, scale)
		if (layout.pages > 1) {
			pageHeight = Math.max(1, pageHeight - footer / scale - 8)
			layout = layoutWidgets(widgets, width, screenWidth, pageHeight, scale)
		}
		if (attached) {
			this.pageHeight = pageHeight
		}
		this.pageNavigation.hidden = layout.pages === 1
		this.pageCount = layout.pages
		this.currentPage = Math.min(this.currentPage, this.pageCount - 1)
		this.height = layout.height
		this.stage.style.height = `${this.height}px`
		if (this.background) {
			this.background.width = width
			this.background.height = this.height
		}
		for (const [index, entry] of this.entries.entries()) {
			const box = layout.items[index],
				rotation = entry.config.rotation ?? 0,
				sideways = rotation === 90 || rotation === 270
			Object.assign(
				entry.visual,
				sideways
					? {
							x: box.x + (box.width - box.height) / 2,
							y: box.y + (box.height - box.width) / 2,
							width: box.height,
							height: box.width,
							rotation
						}
					: { ...box, rotation }
			)
			entry.page = box.page
			const r = entry.visual
			const size = entry.element.querySelector<HTMLOutputElement>(".cs-widget-size")
			if (size) {
				size.value = `${Math.round(box.width)} × ${Math.round(box.height)} px`
			}
			r.compact = r.height * scale < 100
			entry.element.classList.toggle("cs-compact", r.compact)
			entry.element.title = r.compact ? entry.binding.descriptor.label : ""
			if (r.choices) {
				r.choices.resize(r.width - 16, r.height - choiceChrome(r.choices.element), scale)
			}
			const grid = entry.element.querySelector<HTMLElement>(".cs-note-grid")
			if (grid) {
				r.musicView = resizeMusicGrid(grid, r.width, r.height, scale)
			}
			if (r.relative) {
				const rect = relativeRect(r.width, r.height)
				r.relative.minimumKeySize = 55 / scale
				r.relative.width = rect.width
				r.relative.height = rect.height
			}
			Object.assign(entry.element.style, {
				left: `${r.x}px`,
				top: `${r.y}px`,
				width: `${r.width}px`,
				height: `${r.height}px`,
				transform: `rotate(${rotation}deg)`
			})
		}
		this.updatePage()
	}
	/** Select a gadget page without moving the surface or scrolling its contents. */
	showPage(index: number): void {
		const page = Math.max(0, Math.min(this.pageCount - 1, Math.floor(index)))
		if (page !== this.currentPage) {
			this.releasePointers()
			this.currentPage = page
		}
		this.updatePage()
	}
	private updatePage(): void {
		for (const entry of this.entries) {
			const hidden = entry.page !== this.currentPage
			if (hidden && !entry.element.hidden) {
				for (const [id, gesture] of this.gestures) {
					if (gesture.entry === entry) {
						this.pointerUp(id)
					}
				}
				entry.release?.()
				if (entry.element.contains(document.activeElement)) {
					this.viewport.focus({ preventScroll: true })
				}
			}
			entry.element.hidden = hidden
			entry.element.inert = hidden
		}
		this.previousPage.disabled = this.currentPage === 0
		this.nextPage.disabled = this.currentPage === this.pageCount - 1
		this.pageLabel.textContent = `Page ${this.currentPage + 1} of ${this.pageCount}`
		this.viewport.setAttribute(
			"aria-label",
			`Control gadgets, page ${this.currentPage + 1} of ${this.pageCount}`
		)
	}

	private refresh(): void {
		if (!this.visible || document.hidden) {
			return
		}
		for (const entry of this.entries) {
			if (!entry.binding.subscribe) {
				entry.dirty = true
			}
		}
		if (this.visible && !document.hidden) {
			this.updateFeedback()
		}
	}
	private updateFeedback(): void {
		for (const entry of this.entries) {
			if (entry.semanticDirty) {
				entry.update(entry.visual.value)
				entry.semanticDirty = false
			}
			if (
				(!entry.dirty && entry.visual.widget !== "meter") ||
				entry.reading ||
				entry.busy ||
				entry.pending !== undefined ||
				entry.actions.length > 0 ||
				entry.visual.active ||
				entry.missing
			) {
				continue
			}
			entry.dirty = false
			entry.reading = true
			const version = entry.version
			const accept = (value: ControlValue | undefined) => {
				if (
					this.disposed ||
					version !== entry.version ||
					entry.busy ||
					entry.pending !== undefined ||
					entry.visual.active
				) {
					return
				}
				const unavailable = value === undefined && entry.visual.widget !== "button"
				if (
					!sameValue(value, entry.visual.value) ||
					unavailable !== entry.visual.unavailable
				) {
					entry.visual.value = value
					if (entry.visual.pad && typeof value === "number") {
						entry.visual.pad.set(normalize(entry.binding.descriptor, value))
					}
					entry.visual.unavailable = unavailable
					entry.semanticDirty = true
				}
			}
			const failed = () => {
				if (
					this.disposed ||
					version !== entry.version ||
					entry.busy ||
					entry.pending !== undefined ||
					entry.visual.active
				) {
					return
				}
				entry.visual.unavailable = true
				entry.semanticDirty = true
			}
			try {
				const value = entry.binding.read()
				if (value instanceof Promise) {
					void value.then(accept, failed).finally(() => {
						entry.reading = false
					})
				} else {
					accept(value)
					entry.reading = false
				}
			} catch {
				failed()
				entry.reading = false
			}
		}
	}
	private write(entry: Entry, value: ControlValue, edge = false): void {
		if (entry.visual.unavailable) {
			return
		}
		try {
			value = validateValue(
				{ ...entry.binding.descriptor, widget: entry.visual.widget },
				value
			)
		} catch (error) {
			this.status.textContent = String(error)
			return
		}
		const padEdge =
			entry.visual.widget === "pad" &&
			(edge ||
				normalize(entry.binding.descriptor, Number(entry.visual.value)) > 0 !==
					normalize(entry.binding.descriptor, Number(value)) > 0)
		const relativeEdge =
			(entry.visual.widget === "relative-keys" ||
				entry.visual.widget === "strum" ||
				(isMusicGrid(entry.visual.widget) && entry.binding.descriptor.music?.live)) &&
			edge
		entry.visual.value = value
		if (["button", "toggle", "radio", "select"].includes(entry.visual.widget)) {
			// Frame-clock timestamp drives the GPU trigger flash; no timers or extra state.
			entry.visual.triggeredAt = performance.now() / 1000
		}
		if (entry.visual.widget === "pad") {
			entry.visual.active = normalize(entry.binding.descriptor, Number(value)) > 0
			entry.visual.pad?.set(normalize(entry.binding.descriptor, Number(value)))
		}
		if (entry.visual.widget === "relative-keys") {
			entry.visual.active = !!entry.visual.relative?.contacts.size
		}
		if (entry.visual.widget === "strum") {
			entry.visual.active = !!entry.visual.strum?.contacts.size
		}
		entry.semanticDirty = true
		if (entry.visual.widget === "button" || padEdge || relativeEdge) {
			if (padEdge || relativeEdge) {
				entry.pending = undefined
			}
			entry.actions.push(value)
		} else {
			entry.pending = value
		}
		entry.version++
		if (
			entry.visual.widget === "button" ||
			padEdge ||
			relativeEdge ||
			![
				"dial",
				"rotation",
				"slider",
				"number",
				"xy",
				"range",
				"envelope",
				"pad",
				"relative-keys",
				"strum"
			].includes(entry.visual.widget)
		) {
			void this.flushEntry(entry)
		}
	}
	private flushWrites(): void {
		for (const entry of this.entries) {
			if (entry.pending !== undefined || entry.actions.length) {
				void this.flushEntry(entry)
			}
		}
	}
	private async flushEntry(entry: Entry): Promise<void> {
		if (entry.busy) {
			return
		}
		entry.busy = true
		try {
			do {
				const action = entry.actions.length > 0
				const next = action ? entry.actions.shift()! : entry.pending!
				if (!action) {
					entry.pending = undefined
				}
				const result = entry.binding.write(next)
				if (result) {
					await result
				}
			} while (
				entry.actions.length &&
				(!this.disposed ||
					entry.visual.widget === "pad" ||
					entry.visual.widget === "relative-keys" ||
					entry.visual.widget === "strum")
			)
			this.status.textContent = ""
			this.options.configurationChanged?.()
		} catch (error) {
			this.status.textContent = String(error)
			entry.pending = undefined
			entry.actions = []
		} finally {
			entry.busy = false
		}
	}
	/** Local surface coordinates also accept projected XR rays/hand positions. */
	pointerDown(id: number, x: number, y: number, fine = false, pressure = 1): boolean {
		const entry = this.entries.find((e) => {
			if (e.page !== this.currentPage) {
				return false
			}
			const point = widgetPoint(x, y, e.visual)
			return (
				point.x >= e.visual.x &&
				point.x <= e.visual.x + e.visual.width &&
				point.y >= e.visual.y &&
				point.y <= e.visual.y + e.visual.height
			)
		})
		if (
			!entry ||
			this.editing ||
			entry.visual.unavailable ||
			entry.binding.descriptor.disabled ||
			entry.binding.descriptor.readOnly ||
			["text", "color", "meter", "display"].includes(entry.visual.widget)
		) {
			return false
		}
		const value = entry.visual.value
		const originalX = x,
			originalY = y
		;({ x, y } = widgetPoint(x, y, entry.visual))
		if (entry.visual.widget === "envelope") {
			if ([...this.gestures.values()].some((gesture) => gesture.entry === entry)) {
				return false
			}
			const geometry = envelopeGeometry(
				entry.binding.descriptor,
				value,
				entry.visual.width,
				entry.visual.height
			)
			const distances = geometry.points
				.slice(1)
				.map(([px, py]) => Math.hypot(x - entry.visual.x - px, y - entry.visual.y - py))
			const knobAxis = geometry.knobs.findIndex(
				(knob) =>
					Math.hypot(x - entry.visual.x - knob.x, y - entry.visual.y - knob.y) <=
					Math.max(22, knob.radius)
			)
			const axis = knobAxis >= 0 ? knobAxis : distances.indexOf(Math.min(...distances))
			if (knobAxis < 0 && distances[axis] > 24) {
				return false
			}
			this.gestures.set(id, {
				entry,
				startY: y,
				startValue: 0,
				position: 0,
				axis,
				pressure,
				envelope: { x, y, values: geometry.values, knob: knobAxis >= 0 }
			})
			entry.visual.active = true
			this.viewport.focus({ preventScroll: true })
			return true
		}
		if (entry.visual.relative || entry.visual.strum) {
			const rect = relativeRect(entry.visual.width, entry.visual.height)
			this.gestures.set(id, {
				entry,
				startY: y,
				startValue: 0,
				axis: 0,
				pressure,
				position: 0
			})
			const controller = (entry.visual.relative ?? entry.visual.strum)!
			controller.down(
				id,
				clamp((x - entry.visual.x - rect.x) / rect.width),
				clamp((y - entry.visual.y - rect.y) / rect.height),
				pressure
			)
			return true
		}
		if (isMusicGrid(entry.visual.widget)) {
			const d = entry.binding.descriptor,
				options = musicOptions(entry.visual.widget, d.music),
				rect = musicRect(
					entry.visual.width,
					entry.visual.height,
					11 / (entry.visual.musicView?.gap ?? 11)
				)
			const px = x - entry.visual.x - rect.x,
				py = y - entry.visual.y - rect.y
			if (px < 0 || py < 0 || px >= rect.width || py >= rect.height) {
				return false
			}
			const view = entry.visual.musicView ?? {
				row: 0,
				column: 0,
				rows: options.pitches.length,
				columns: options.steps,
				gap: 11
			}
			const rows = Math.min(view.rows, options.pitches.length - view.row),
				columns = Math.min(view.columns, options.steps - view.column)
			const cw = (rect.width + view.gap) / columns,
				ch = (rect.height + view.gap) / rows
			if (px % cw >= cw - view.gap || py % ch >= ch - view.gap) {
				return false
			}
			const index =
				(view.row + Math.floor(py / ch)) * options.steps + view.column + Math.floor(px / cw)
			const values = musicValues(d, value),
				tab = entry.visual.widget === "guitar-tab"
			values[index] = (tab ? values[index] >= 0 : values[index] > 0)
				? tab
					? -1
					: 0
				: tab
					? 0
					: clamp(pressure)
			this.write(entry, values, true)
			return true
		}
		if (entry.visual.widget === "dial" || entry.visual.widget === "rotation") {
			entry.element.focus({ preventScroll: true })
		}
		const axis =
			entry.visual.widget === "range" && Array.isArray(value)
				? Number(
						Math.abs(
							normalize(entry.binding.descriptor, value[0]) -
								(x - entry.visual.x) / entry.visual.width
						) >
							Math.abs(
								normalize(entry.binding.descriptor, value[1]) -
									(x - entry.visual.x) / entry.visual.width
							)
					)
				: 0
		this.gestures.set(id, {
			entry,
			startY: y,
			startValue: normalize(entry.binding.descriptor, Number(value)),
			axis,
			pressure: clamp(pressure),
			position: normalize(entry.binding.descriptor, Number(value)),
			angle:
				Math.hypot(
					x - entry.visual.x - entry.visual.width / 2,
					y - entry.visual.y - 48 - (entry.visual.height - 76) / 2
				) >= 6
					? Math.atan2(
							x - entry.visual.x - entry.visual.width / 2,
							-(y - entry.visual.y - 48 - (entry.visual.height - 76) / 2)
						)
					: undefined
		})
		entry.visual.active = true
		if (entry.visual.widget === "pad") {
			this.updatePad(entry, true)
		} else if (entry.visual.widget === "button") {
			void this.write(entry, entry.binding.descriptor.defaultValue ?? 1)
		} else if (entry.visual.widget === "toggle") {
			void this.write(entry, entry.config.momentary ? true : !value)
		} else if (entry.visual.widget === "select" && entry.binding.descriptor.choices?.length) {
			const choices = entry.binding.descriptor.choices,
				index = choices.findIndex((c) => sameValue(c.value, value))
			void this.write(entry, choices[(index + 1) % choices.length].value)
		} else {
			this.pointerMove(id, originalX, originalY, fine)
		}
		return true
	}
	pointerMove(id: number, x: number, y: number, fine = false, pressure = 1): void {
		const gesture = this.gestures.get(id)
		if (!gesture) {
			return
		}
		if (gesture.entry.visual.widget === "pad") {
			gesture.pressure = clamp(pressure)
			this.updatePad(gesture.entry)
			return
		}
		if (gesture.entry.visual.relative || gesture.entry.visual.strum) {
			const v = gesture.entry.visual,
				point = widgetPoint(x, y, v),
				rect = relativeRect(v.width, v.height)
			const controller = (v.relative ?? v.strum)!
			controller.move(
				id,
				clamp((point.x - v.x - rect.x) / rect.width),
				clamp((point.y - v.y - rect.y) / rect.height),
				pressure
			)
			return
		}
		const { entry } = gesture,
			{
				visual: v,
				binding: { descriptor: d }
			} = entry
		;({ x, y } = widgetPoint(x, y, v))
		if (v.widget === "envelope" && gesture.envelope) {
			const start = gesture.envelope
			if (start.knob) {
				const next = [...start.values]
				const max = envelopeGeometry(d, start.values, v.width, v.height).maxima[
					gesture.axis
				]
				next[gesture.axis] += ((start.y - y) / (fine ? 1600 : 160)) * max
				void this.write(entry, next)
				return
			}
			void this.write(
				entry,
				moveEnvelope(
					d,
					start.values,
					gesture.axis,
					(x - start.x) / (fine ? 10 : 1),
					(y - start.y) / (fine ? 10 : 1),
					v.width,
					v.height
				)
			)
			return
		}
		const px = clamp((x - v.x - 8 - v.width * 0.08) / (v.width * 0.84 - 16)),
			py = clamp(1 - (y - v.y - 22 - (v.height - 24) * 0.08) / ((v.height - 24) * 0.84))
		if (v.widget === "dial" || v.widget === "rotation") {
			const settings = dialOptions(v.dial)
			const direction = settings.reverse ? -1 : 1
			if (settings.input === "angular") {
				const dx = x - v.x - v.width / 2,
					dy = y - v.y - 48 - (v.height - 76) / 2
				if (Math.hypot(dx, dy) < 6) {
					gesture.angle = undefined
					return
				}
				const angle = Math.atan2(dx, -dy)
				if (gesture.angle !== undefined) {
					const delta = Math.atan2(
						Math.sin(angle - gesture.angle),
						Math.cos(angle - gesture.angle)
					)
					gesture.position +=
						((delta / ((settings.sweepAngle * Math.PI) / 180)) * direction) /
						(fine ? 10 : 1)
				}
				gesture.angle = angle
			} else {
				gesture.position += ((gesture.startY - y) / (fine ? 1600 : 160)) * direction
				gesture.startY = y
			}
			gesture.position =
				settings.mode === "rotation"
					? ((gesture.position % 1) + 1) % 1
					: clamp(gesture.position)
			void this.write(entry, denormalize(d, dialPosition(gesture.position, settings)))
		} else if (v.widget === "number") {
			void this.write(
				entry,
				denormalize(d, gesture.startValue + (gesture.startY - y) / (fine ? 1600 : 160))
			)
		} else if (v.widget === "slider") {
			const [position] = this.respond(gesture, [px], [gesture.startValue])
			void this.write(entry, denormalize(d, position))
		} else if (v.widget === "xy") {
			const current = Array.isArray(v.value) ? v.value.map((n) => normalize(d, n)) : [0, 0]
			const [nx, ny] = this.respond(gesture, [px, py], current)
			void this.write(entry, [denormalize(d, nx), denormalize(d, ny)])
		} else if (v.widget === "range") {
			const values = Array.isArray(v.value) ? [...v.value] : [d.min ?? 0, d.max ?? 1]
			values[gesture.axis] = denormalize(d, px)
			void this.write(entry, values)
		} else if (v.widget === "radio" && d.choices?.length) {
			const page = v.choices?.layout
			const options = page?.choices ?? d.choices
			const { columns, rows } = page ?? choiceGrid(options.length)
			const gap = page?.gap ?? 11
			const width = v.width - 16,
				height = page?.height ?? v.height - 40
			const cx = x - v.x - 8,
				cy = y - v.y - 32
			if (cx < 0 || cx > width || cy < 0 || cy > height) {
				return
			}
			const cw = (width - gap * (columns - 1)) / columns
			const ch = (height - gap * (rows - 1)) / rows
			const column = Math.floor(cx / (cw + gap)),
				row = Math.floor(cy / (ch + gap))
			if (cx - column * (cw + gap) > cw || cy - row * (ch + gap) > ch) {
				return
			}
			const choice = options[row * columns + column]
			if (choice) {
				this.write(entry, choice.value)
			}
		}
	}
	/** Relative response keeps the first touch's distance from the value on each axis. */
	private respond(gesture: Gesture, touch: number[], current: number[]): number[] {
		if (gesture.entry.config.response !== "relative") {
			return touch
		}
		gesture.offset ??= touch.map((position, axis) => current[axis] - position)
		return touch.map((position, axis) => clamp(position + gesture.offset![axis]))
	}
	pointerUp(id: number): void {
		const gesture = this.gestures.get(id)
		this.gestures.delete(id)
		this.pressurePointers.delete(id)
		if (gesture) {
			if (gesture.entry.visual.relative || gesture.entry.visual.strum) {
				;(gesture.entry.visual.relative ?? gesture.entry.visual.strum)!.up(id)
				gesture.entry.visual.active = !!(gesture.entry.visual.relative ??
					gesture.entry.visual.strum)!.contacts.size
				return
			}
			if (gesture.entry.visual.widget === "pad") {
				this.updatePad(
					gesture.entry,
					![...this.gestures.values()].some((g) => g.entry === gesture.entry)
				)
				return
			}
			gesture.entry.visual.active = [...this.gestures.values()].some(
				(g) => g.entry === gesture.entry
			)
			if (
				gesture.entry.visual.widget === "toggle" &&
				gesture.entry.config.momentary &&
				!gesture.entry.visual.active
			) {
				void this.write(gesture.entry, false)
			}
			// Commit the final value even when a drag ends between animation frames.
			if (gesture.entry.pending !== undefined) {
				void this.flushEntry(gesture.entry)
			}
		}
	}
	private updatePad(entry: Entry, edge = false): void {
		let pressure = 0
		for (const gesture of this.gestures.values()) {
			if (gesture.entry === entry) {
				pressure = Math.max(pressure, gesture.pressure)
			}
		}
		const value = denormalize(entry.binding.descriptor, pressure)
		if (edge || !sameValue(value, entry.visual.value)) {
			void this.write(entry, value, edge)
		}
		entry.visual.active = pressure > 0
	}
	private releasePointers(): void {
		for (const id of this.gestures.keys()) {
			this.pointerUp(id)
		}
		for (const entry of this.entries) {
			entry.release?.()
		}
	}
	private addPanel(panel: SurfacePanel): void {
		this.options.state.widgets.push({ key: panel.key, widget: "panel", span: 2 })
		this.rebuild()
		this.save()
		this.layoutStatus.textContent = `${panel.label} panel added`
	}
	/** A free-text label; its Properties set the text, colour and lock. */
	private addLabel(): void {
		if (this.options.state.widgets.length >= 2048) {
			return
		}
		const config: SurfaceWidget = {
			key: `label:${crypto.randomUUID()}`,
			widget: "label",
			label: "Label",
			span: 2,
			height: 56
		}
		this.options.state.widgets.push(config)
		this.rebuild()
		this.save()
		const entry = this.entries.find((item) => item.config === config)
		this.showPage(entry?.page ?? 0)
		if (entry) {
			this.propertiesDialog(entry, "Label", ["label"])
		}
		this.layoutStatus.textContent = "Label added"
	}
	private addXY(): void {
		const previousFocus =
			document.activeElement instanceof HTMLElement &&
			document.activeElement !== document.body
				? document.activeElement
				: null
		const numeric = this.options.bindings.filter(
			(b) =>
				["dial", "slider", "number"].includes(b.descriptor.widget) && !b.descriptor.readOnly
		)
		const dialog = document.createElement("dialog"),
			form = document.createElement("form"),
			title = document.createElement("h2")
		title.textContent = "Add an XY pad"
		form.method = "dialog"
		form.append(title)
		const parameters = numeric.map((b) => ({
			name: `${b.sourceLabel}: ${b.descriptor.label}`,
			value: b.key
		}))
		const selects = ["X parameter", "Y parameter"].map((text, axis) => {
			const select = gadgetSelect(text, parameters, numeric[axis]?.key ?? "")
			form.append(select.host)
			return select
		})
		const add = this.button("Add", () => {
			const [x, y] = selects.map((s) => s.value())
			if (!x || !y || x === y) {
				return
			}
			this.options.state.widgets.push({ key: x, yKey: y, widget: "xy", span: 2 })
			this.rebuild()
			this.save()
			dialog.close()
		})
		add.disabled = numeric.length < 2
		form.append(
			add,
			this.button("Cancel", () => dialog.close())
		)
		dialog.append(form)
		document.body.append(dialog)
		dialog.addEventListener(EVENT_KEY_DOWN, (event) => event.stopPropagation())
		dialog.addEventListener(
			EVENT_CLOSE,
			() => {
				dialog.remove()
				if (previousFocus?.isConnected) {
					previousFocus.focus()
				}
			},
			{ once: true }
		)
		this.abort.signal.addEventListener(EVENT_ABORT, () => dialog.close(), { once: true })
		dialog.showModal()
	}
	private updateBackground(): void {
		const options = this.options.state.background
		const binding = options ? this.visualiserBinding(options, "surface-background") : undefined
		this.background =
			options && binding
				? {
						key: "surface-background",
						x: 0,
						y: 0,
						width: this.stage.clientWidth || 640,
						height: this.height,
						widget: "visualiser",
						background: true,
						descriptor: binding.descriptor,
						sourceId: binding.sourceId,
						sourceLabel: binding.sourceLabel,
						value: 0
					}
				: undefined
		this.visualiserLastSample = -Infinity
		this.updateVisualiserCycle()
	}
	private visualiserChoices(): SurfaceVisualiser[] {
		const current = this.options.state.background
		return VISUALISER_KINDS.flatMap((kind) => {
			const source =
				this.visualiserSources.find(
					(source) => source.id === current?.sourceId && source.kinds.includes(kind)
				) ?? this.visualiserSources.find((source) => source.kinds.includes(kind))
			return source ? [{ sourceId: source.id, kind }] : []
		})
	}
	private updateVisualiserCycle(): void {
		if (!this.visualiserCycle) {
			return
		}
		this.visualiserCycle.hidden = this.editing || !this.visualiserSources.length
		const current = this.options.state.background,
			kind = current?.kind ?? "off"
		const label = kind[0].toUpperCase() + kind.slice(1)
		this.label(this.visualiserCycle, `Visualiser: ${label}`, "visualiser", label)
		this.visualiserCycle.title = current
			? `${label}: ${this.visualiserSources.find((source) => source.id === current.sourceId)?.label ?? "Unavailable source"}`
			: "Visualiser off"
		this.visualiserCycle.setAttribute(
			"aria-description",
			`${this.visualiserCycle.title}. Activate to cycle through available visualisers and off.`
		)
	}
	private cycleVisualiser(): void {
		const choices = this.visualiserChoices(),
			current = this.options.state.background
		const index = current
			? choices.findIndex(
					(choice) => choice.sourceId === current.sourceId && choice.kind === current.kind
				)
			: choices.length
		const next = choices[(index + 1) % (choices.length + 1)]
		this.options.state.background = next
			? { ...next, opacity: next.kind === "notes" ? 0.32 : 0.22 }
			: null
		this.updateBackground()
		this.save()
		this.layoutStatus.textContent = this.visualiserCycle?.title ?? "Visualiser changed"
	}
	private visibleVisuals(): WidgetVisual[] {
		// Panels are DOM; a face drawn under them would only show through.
		const visuals = this.entries
			.filter(
				(entry) =>
					entry.page === this.currentPage &&
					entry.visual.widget !== "panel" &&
					entry.visual.widget !== "label"
			)
			.map((entry) => entry.visual)
		return this.background ? [this.background, ...visuals] : visuals
	}
	private visualiserBinding(options: SurfaceVisualiser, key: string): ControlBinding {
		const source = this.visualiserSources.find((source) => source.id === options.sourceId)
		const parameter = options.sourceId.startsWith("control:")
			? this.options.bindings.find((binding) => binding.key === options.sourceId.slice(8))
			: undefined
		return {
			key,
			sourceId: source?.sourceId ?? options.sourceId,
			sourceLabel: source?.label ?? options.sourceId,
			descriptor: {
				id: key,
				label: parameter?.descriptor.label ?? options.kind,
				widget: "visualiser",
				readOnly: true,
				min: 0,
				max: 1,
				visualiser: options
			},
			read: () => {
				const frame = this.visualiserFrames.get(`${options.sourceId}:${options.kind}`)
				return frame?.available ? frame.level : undefined
			},
			write: () => {}
		}
	}
	private updateVisualisers(): void {
		const visuals = this.visibleVisuals().filter((visual) => visual.descriptor.visualiser)
		if (!visuals.length) {
			return
		}
		const now = performance.now(),
			interval = this.motion.matches ? 100 : 1000 / 60
		const sample =
			!this.options.state.visualisersPaused &&
			now - this.visualiserLastSample >= interval - 0.5
		const sampled = new Set<string>()
		for (const visual of visuals) {
			const options = visual.descriptor.visualiser!,
				key = `${options.sourceId}:${options.kind}`
			let frame = this.visualiserFrames.get(key)
			if (!frame) {
				frame = new VisualiserFrame()
				this.visualiserFrames.set(key, frame)
			}
			if (sample && !sampled.has(key)) {
				const source = this.visualiserSources.find(
					(source) => source.id === options.sourceId
				)
				try {
					frame.update(
						source?.kinds.includes(options.kind)
							? source.read(options.kind)
							: undefined,
						options.kind
					)
				} catch {
					frame.update(undefined, options.kind)
				}
				sampled.add(key)
			}
			visual.visualiser = frame
			visual.unavailable = !frame.available
		}
		if (sample) {
			this.visualiserLastSample = now
		}
	}
	private addControls(trigger: HTMLButtonElement): void {
		const dialog = document.createElement("dialog"),
			title = document.createElement("h2"),
			choices = document.createElement("div")
		dialog.className = "cs-add-dialog"
		title.id = `add-controls-${crypto.randomUUID()}`
		title.textContent = "Add controls"
		dialog.setAttribute("aria-labelledby", title.id)
		choices.className = "cs-add-choices"
		for (const item of [
			...(this.options.addControls ?? []).map((item) => ({ ...item, icon: "control" })),
			...(this.options.panels ?? [])
				.filter((panel) => !this.options.state.widgets.some((w) => w.key === panel.key))
				.map((panel) => ({
					label: `Add ${panel.label} panel`,
					icon: "control",
					action: () => this.addPanel(panel)
				})),
			{ label: "Add XY pad", icon: "xy", action: () => this.addXY() },
			{ label: "Add label", icon: "properties", action: () => this.addLabel() },
			{ label: "Add visualiser…", icon: "visualiser", action: () => this.addVisualiser() }
		]) {
			const choice = this.button(item.label, () => {
				dialog.close()
				item.action()
			})
			choice.prepend(menuIcon(item.icon))
			choices.append(choice)
		}
		dialog.append(
			title,
			choices,
			this.button("Cancel", () => dialog.close())
		)
		dialog.addEventListener(EVENT_KEY_DOWN, (event) => event.stopPropagation())
		dialog.addEventListener(
			EVENT_CLOSE,
			() => {
				dialog.remove()
				// Do not steal focus from a follow-on chooser opened by an action.
				if (!document.querySelector("dialog[open]") && trigger.isConnected) {
					trigger.focus()
				}
			},
			{ once: true }
		)
		this.abort.signal.addEventListener(
			EVENT_ABORT,
			() => {
				dialog.close()
				dialog.remove()
			},
			{ once: true }
		)
		document.body.append(dialog)
		dialog.showModal()
		choices.querySelector("button")?.focus()
	}

	private addVisualiser(): void {
		const previousFocus =
			document.activeElement instanceof HTMLElement &&
			document.activeElement !== document.body
				? document.activeElement
				: null
		const dialog = document.createElement("dialog"),
			form = document.createElement("form"),
			title = document.createElement("h2")
		dialog.className = "cs-size-dialog cs-visualiser-dialog"
		title.textContent = "Data visualisers"
		title.id = `visualiser-${crypto.randomUUID()}`
		dialog.setAttribute("aria-labelledby", title.id)
		form.method = "dialog"
		form.append(title)
		const kindsOf = (id: string) =>
			(this.visualiserSources.find((item) => item.id === id)?.kinds ?? []).map((value) => ({
				name: value[0].toUpperCase() + value.slice(1),
				value
			}))
		const source = gadgetSelect(
			"Data source",
			this.visualiserSources.map((item) => ({ name: item.label, value: item.id })),
			this.visualiserSources[0]?.id ?? "",
			(id) => {
				// Each source offers its own kinds, so replace the type picker with a fresh one.
				const next = gadgetSelect(
					"Visualiser type",
					kindsOf(id),
					kindsOf(id)[0]?.value ?? ""
				)
				kind.host.replaceWith(next.host)
				kind = next
			}
		)
		let kind = gadgetSelect(
			"Visualiser type",
			kindsOf(source.value()),
			kindsOf(source.value())[0]?.value ?? ""
		)
		const placement = gadgetRadio(
			"Placement",
			[
				{ name: "Widget", value: "widget" },
				{ name: "Background", value: "background" }
			],
			"widget"
		)
		const pause = gadgetSwitch(
			"Pause visualisers",
			!!this.options.state.visualisersPaused,
			(checked) => {
				this.options.state.visualisersPaused = checked
				this.save()
			}
		)
		pause.host.classList.add("cs-visualiser-pause")
		form.append(source.host, kind.host, placement.host, pause.host)
		const actions = document.createElement("div")
		actions.className = "cs-visualiser-actions"
		const add = this.button("Add visualiser", () => {
			const options = {
				sourceId: source.value(),
				kind: kind.value() as SurfaceVisualiser["kind"]
			}
			if (!validVisualiser(options)) {
				return
			}
			if (placement.value() === "background") {
				this.options.state.background = {
					...options,
					opacity: options.kind === "notes" ? 0.32 : 0.22
				}
			} else {
				if (this.options.state.widgets.length >= 2048) {
					return
				}
				this.options.state.widgets.push({
					key: `visualiser:${crypto.randomUUID()}`,
					widget: "visualiser",
					visualiser: options,
					span: 2,
					height: 240
				})
			}
			if (placement.value() === "background") {
				this.updateBackground()
			} else {
				this.rebuild()
			}
			this.save()
			dialog.close()
			if (placement.value() === "widget") {
				this.showPage(this.entries.at(-1)?.page ?? 0)
			}
		})
		add.disabled = !this.visualiserSources.length
		actions.append(add)
		if (!this.visualiserSources.length) {
			const message = document.createElement("p")
			message.textContent =
				"Connect audio outputs or numeric controls to make data sources available."
			form.append(message)
		}
		if (this.options.state.background) {
			actions.append(
				this.button("Remove background", () => {
					this.options.state.background = null
					this.updateBackground()
					this.save()
					dialog.close()
				})
			)
		}
		actions.append(this.button("Close", () => dialog.close()))
		form.append(actions)
		dialog.append(form)
		document.body.append(dialog)
		dialog.addEventListener(EVENT_KEY_DOWN, (event) => event.stopPropagation())
		dialog.addEventListener(
			EVENT_CLOSE,
			() => {
				dialog.remove()
				if (previousFocus?.isConnected) {
					previousFocus.focus()
				}
			},
			{ once: true }
		)
		this.abort.signal.addEventListener(EVENT_ABORT, () => dialog.close(), { once: true })
		dialog.showModal()
	}
	private async enterXR(): Promise<void> {
		if (this.enteringXR) {
			return
		}
		if (this.xr) {
			await this.xr.end()
			return
		}
		if (!this.renderer) {
			this.status.textContent = "WebGPU must be available before entering VR."
			return
		}
		this.enteringXR = true
		try {
			const { startSurfaceXR } = await import("./xr")
			this.xr = await startSurfaceXR(
				this.renderer,
				() => {
					this.updateBeat()
					this.updateVisualisers()
					this.flushWrites()
					this.updateFeedback()
					return {
						widgets: this.visibleVisuals(),
						width: this.stage.clientWidth,
						height: this.height
					}
				},
				this,
				() => {
					this.xr = undefined
					this.label(this.vrButton, "Enter VR", "vr")
					this.syncToolbar()
					this.releasePointers()
				},
				(error) => {
					this.status.textContent = String(error)
				}
			)
			if (this.disposed) {
				await this.xr.end()
				this.xr = undefined
				return
			}
			this.label(this.vrButton, "Exit VR", "vr")
			this.syncToolbar()
		} catch (error) {
			this.status.textContent = String(error)
		} finally {
			this.enteringXR = false
		}
	}
	setVisualEffects(options: SurfaceVisualEffects): void {
		const effects = { ...this.options.visualEffects, ...options }
		this.renderer?.setVisualEffects(effects)
		this.options.visualEffects = effects
	}
	async setEffect(wgsl: string): Promise<void> {
		if (!this.renderer) {
			throw new Error("WebGPU is unavailable")
		}
		await this.renderer.setEffect(wgsl)
	}
	async setPostEffect(wgsl: string): Promise<void> {
		if (!this.renderer) {
			throw new Error("WebGPU is unavailable")
		}
		await this.renderer.setPostEffect(wgsl)
	}
	destroy(): void {
		if (this.disposed) {
			return
		}
		this.cancelLayoutGesture?.()
		for (const entry of this.entries) {
			if (entry.visual.widget === "pad") {
				entry.pending = undefined
				entry.actions = []
			}
		}
		this.releasePointers()
		this.disposed = true
		this.abort.abort()
		this.unsubscribers.forEach((fn) => fn())
		this.resize.disconnect()
		this.intersection.disconnect()
		clearInterval(this.poll)
		cancelAnimationFrame(this.frame)
		void this.xr?.end().catch(() => {})
		this.renderer?.destroy()
		this.settings?.destroy()
		this.toolbar.remove()
		this.element.remove()
	}
}

/** Height the gadget's padding, title and gap take from its choice grid; 40 before it is laid out. */
function choiceChrome(panel: HTMLElement): number {
	const host = panel.parentElement
	if (!host?.offsetHeight) {
		return 40
	}
	const style = getComputedStyle(host),
		title = panel.previousElementSibling as HTMLElement | null
	return (
		parseFloat(style.paddingTop) +
		parseFloat(style.paddingBottom) +
		(title ? title.offsetHeight + (parseFloat(style.rowGap) || 0) : 0)
	)
}