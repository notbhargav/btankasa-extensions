/**
 * The one place that wakes the model. Everything (background jobs, monitors, graph issues)
 * goes through `alert()`, which injects a custom message with triggerTurn so an idle agent
 * starts a turn and a busy agent sees it after its current tool calls (steer).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const MESSAGE_TYPE = "btankasa-extensions";

export interface Alert {
	source: "job" | "monitor" | "graph";
	/** Short line for the TUI. */
	title: string;
	/** What the model reads. */
	text: string;
	details?: Record<string, unknown>;
}

export type DeliverAs = "steer" | "followUp";

export class Notifier {
	private ctx: ExtensionContext | undefined;
	private active = false;
	private statusParts = new Map<string, () => string | undefined>();

	constructor(
		private pi: ExtensionAPI,
		/** steer: interrupt between tool calls. followUp: wait until the agent is done. */
		private deliverAs: DeliverAs = (process.env.BTANKASA_DELIVER as DeliverAs) || "steer",
	) {}

	bind(ctx: ExtensionContext): void {
		this.ctx = ctx;
		this.active = true;
		this.refreshStatus();
	}

	unbind(): void {
		this.active = false;
		if (this.ctx?.hasUI) {
			for (const key of this.statusParts.keys()) this.ctx.ui.setStatus(key, undefined);
		}
		this.ctx = undefined;
	}

	get context(): ExtensionContext | undefined {
		return this.ctx;
	}

	/** Register a footer status provider, e.g. "⏳ 2 jobs". */
	addStatus(key: string, fn: () => string | undefined): void {
		this.statusParts.set(key, fn);
	}

	refreshStatus(): void {
		if (!this.active || !this.ctx?.hasUI) return;
		for (const [key, fn] of this.statusParts) this.ctx.ui.setStatus(key, fn());
	}

	alert(alert: Alert): void {
		if (!this.active) return;
		try {
			this.pi.sendMessage(
				{
					customType: MESSAGE_TYPE,
					content: alert.text,
					display: true,
					details: { source: alert.source, title: alert.title, ...alert.details },
				},
				{ triggerTurn: true, deliverAs: this.deliverAs },
			);
		} catch (err) {
			// A session that is shutting down can reject messages; never let that crash a timer.
			this.ctx?.ui.notify(`btankasa-extensions: could not deliver alert: ${String(err)}`, "warning");
		}
	}
}
