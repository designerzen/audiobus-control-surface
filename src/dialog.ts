import { EVENT_FOCUS, EVENT_OPEN_CHANGE } from "./events"

/**
 * Helpers for `ag-dialog`, the one dialog every part of the app uses. The host carries the id and
 * classes; `ui-dialog` inside it owns the open state and `ui-dialog-content` is the visible panel.
 */
export type DialogMode = "standard" | "confirm" | "bare"

type DialogRoot = HTMLElement & { open?: boolean }

export interface DialogGadgetOptions {
	/** Names the dialog. `bare` hides it visually but still exposes it to assistive tech. */
	title: string
	mode?: DialogMode
	id?: string
	className?: string
	closeLabel?: string
	/** Whether a press on the backdrop closes the dialog. */
	closeOnOutsidePress?: boolean
	/** Whether Escape, the close button and the backdrop can close it at all. */
	dismissible?: boolean
}

export interface DialogGadget {
	host: HTMLElement
	content: HTMLElement
	title: HTMLElement
	/** Add actions, such as Save and Cancel, to the footer. */
	addActions(...actions: HTMLElement[]): void
}

/** Define the gadget. Opening before it resolves is safe: the state is applied on upgrade. */
export const loadDialogGadget = async (): Promise<void> => {
	await import("accessible-gadgets/src/components/dialog")
}

const dialogRoot = (host: Element): DialogRoot => {
	const root = host.querySelector<DialogRoot>(":scope > ui-dialog")
	if (!root) {
		throw new Error("ag-dialog needs a ui-dialog child")
	}
	return root
}

/** The visible panel, which holds the title, body and footer. */
export const dialogContent = (host: Element): HTMLElement =>
	dialogRoot(host).querySelector<HTMLElement>(":scope > ui-dialog-content")!

export const isDialogOpen = (host: Element): boolean => dialogRoot(host).open === true

/** Writing `open` is silent, like a native field's value, so the change is announced as well. */
function setOpen(host: Element, open: boolean): void {
	const root = dialogRoot(host)
	if ((root.open === true) === open) {
		return
	}
	root.open = open
	root.dispatchEvent(new CustomEvent(EVENT_OPEN_CHANGE, { detail: { value: open } }))
}

/**
 * Open the dialog as a modal. The panel shows a moment later, so name the control to `focus` here
 * rather than focusing it afterwards; a text field also has its text selected. Without one, focus
 * goes to an `autofocus` element or the first control, and returns to where it was on close.
 */
export function openDialog(host: Element, focus?: HTMLElement | null): void {
	void loadDialogGadget()
	if (focus) {
		for (const previous of host.querySelectorAll("[data-autofocus]")) {
			previous.removeAttribute("data-autofocus")
		}
		focus.setAttribute("data-autofocus", "")
		if (focus instanceof HTMLInputElement) {
			focus.addEventListener(EVENT_FOCUS, () => focus.select(), { once: true })
		}
	}
	setOpen(host, true)
}

export function closeDialog(host: Element): void {
	setOpen(host, false)
}

/** Report each close, whichever way it happened. Returns a function that stops listening. */
export function onDialogClose(
	host: Element,
	listener: () => void,
	options: { once?: boolean } = {}
): () => void {
	const root = dialogRoot(host)
	const closed = () => {
		if (options.once) {
			stop()
		}
		listener()
	}
	const changed = (event: Event) => {
		if (event.target !== root || (event as CustomEvent<{ value: boolean }>).detail.value) {
			return
		}
		if (root.open) {
			// A person's close is announced before it takes effect, so wait until it has.
			queueMicrotask(() => {
				if (!event.defaultPrevented) {
					closed()
				}
			})
		} else {
			closed()
		}
	}
	const stop = () => root.removeEventListener(EVENT_OPEN_CHANGE, changed)
	root.addEventListener(EVENT_OPEN_CHANGE, changed)
	return stop
}

/** Matches the panel of an open dialog, for code that yields to one, such as shortcuts. */
export const OPEN_DIALOG = "ui-dialog-content[data-open]"

/** Build a dialog in code. Append `host` to the body, fill `content`, then call `openDialog`. */
export function createDialogGadget({
	title: text,
	mode = "standard",
	id,
	className,
	closeLabel = "Close",
	closeOnOutsidePress = true,
	dismissible = true
}: DialogGadgetOptions): DialogGadget {
	const host = document.createElement("ag-dialog"),
		root = document.createElement("ui-dialog"),
		backdrop = document.createElement("ui-dialog-backdrop"),
		content = document.createElement("ui-dialog-content"),
		title = document.createElement("ui-dialog-title")
	host.setAttribute("mode", mode)
	if (id) {
		host.id = id
	}
	if (className) {
		host.className = className
	}
	if (!closeOnOutsidePress) {
		root.setAttribute("close-on-outside-press", "false")
	}
	if (!dismissible) {
		root.setAttribute("dismissible", "false")
	}
	backdrop.hidden = true
	content.hidden = true
	title.slot = "title"
	title.textContent = text
	content.append(title)
	if (dismissible) {
		const close = dialogCloser("", "close-icon")
		close.slot = "close"
		close.firstElementChild!.setAttribute("aria-label", closeLabel)
		content.append(close)
	}
	root.append(backdrop, content)
	host.append(root)
	let footer: HTMLMenuElement | undefined
	return {
		host,
		content,
		title,
		addActions(...actions) {
			if (!footer) {
				footer = document.createElement("menu")
				footer.slot = "footer"
				footer.className = "dialog-actions"
				content.append(footer)
			}
			for (const action of actions) {
				const item = document.createElement("li")
				item.append(action)
				footer.append(item)
			}
		}
	}
}

/** A button that closes the dialog it sits in, such as Cancel or Done. */
export function dialogCloser(label: string, className = ""): HTMLElement {
	const closer = document.createElement("ui-dialog-close"),
		button = document.createElement("button")
	button.type = "button"
	button.className = className
	button.textContent = label
	closer.append(button)
	return closer
}