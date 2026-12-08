/**
 * Generic overlay: a list of items, and a scrollable live detail view for one item.
 * /jobs and /monitors both use it with their own items.
 *
 *   list:   ↑↓ select · Enter open · k kill/stop · Esc close
 *   detail: ↑↓ PgUp PgDn scroll · g/G top/bottom (G follows) · f follow · k kill/stop · Esc back
 */
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, type TUI, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export interface PanelItem {
	key: string;
	/** One line in the list. */
	line(theme: Theme): string;
	/** Fixed lines at the top of the detail view. */
	header(theme: Theme): string[];
	/** Scrollable detail content (raw text lines, ANSI allowed). */
	body(): string[];
	/** Start the detail view scrolled to the end and keep following new output. */
	follow: boolean;
	/** Optional stop action, shown as "k <label>". */
	stop?: { label: string; run(): void };
}

export interface PanelSource {
	title: string;
	items(): PanelItem[];
	empty: string;
}

/** Strip what breaks a TUI line: carriage-return overwrites (keep the last frame) and control chars. */
function cleanLine(line: string): string {
	const cr = line.lastIndexOf("\r");
	const last = cr >= 0 ? line.slice(cr + 1) : line;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional
	return last.replace(/\t/g, "    ").replace(/[\x00-\x08\x0B\x0C\x0E-\x1A\x1C-\x1F\x7F]/g, "");
}

class Panel implements Component {
	private mode: "list" | "detail";
	private selected = 0;
	private openKey: string | undefined;
	private top = 0;
	private following = true;
	private timer: NodeJS.Timeout;
	private openedDirectly: boolean;

	constructor(
		private tui: TUI,
		private theme: Theme,
		private source: PanelSource,
		private close: () => void,
		initialKey?: string,
	) {
		this.openedDirectly = Boolean(initialKey);
		this.mode = initialKey ? "detail" : "list";
		if (initialKey) this.open(initialKey);
		// Live: re-render twice a second while open.
		this.timer = setInterval(() => this.tui.requestRender(), 500);
	}

	private height(): number {
		return Math.max(12, Math.floor(this.tui.terminal.rows * 0.85));
	}

	private open(key: string): void {
		this.openKey = key;
		this.mode = "detail";
		const item = this.current();
		this.following = item?.follow ?? false;
		this.top = 0;
	}

	private current(): PanelItem | undefined {
		return this.source.items().find((i) => i.key === this.openKey);
	}

	private finish(): void {
		clearInterval(this.timer);
		this.close();
	}

	handleInput(data: string): void {
		const items = this.source.items();
		if (this.mode === "list") {
			if (matchesKey(data, "escape") || data === "q") return this.finish();
			if (matchesKey(data, "up")) this.selected = Math.max(0, this.selected - 1);
			else if (matchesKey(data, "down")) this.selected = Math.min(items.length - 1, this.selected + 1);
			else if ((matchesKey(data, "enter") || matchesKey(data, "right")) && items[this.selected]) this.open(items[this.selected].key);
			else if (data === "k") items[this.selected]?.stop?.run();
			this.tui.requestRender();
			return;
		}

		const page = Math.max(1, this.height() - 8);
		if (matchesKey(data, "escape") || matchesKey(data, "left") || data === "q") {
			if (this.openedDirectly) return this.finish();
			this.mode = "list";
		} else if (matchesKey(data, "up")) {
			this.following = false;
			this.top = Math.max(0, this.top - 1);
		} else if (matchesKey(data, "down")) {
			this.top += 1;
		} else if (matchesKey(data, "pageUp")) {
			this.following = false;
			this.top = Math.max(0, this.top - page);
		} else if (matchesKey(data, "pageDown") || data === " ") {
			this.top += page;
		} else if (data === "g" || matchesKey(data, "home")) {
			this.following = false;
			this.top = 0;
		} else if (data === "G" || matchesKey(data, "end") || data === "f") {
			this.following = data === "f" ? !this.following : true;
		} else if (data === "k") {
			this.current()?.stop?.run();
		}
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const th = this.theme;
		const inner = Math.max(10, width - 2);
		const pad = (s: string) => {
			const t = truncateToWidth(s, inner);
			return t + " ".repeat(Math.max(0, inner - visibleWidth(t)));
		};
		const row = (s: string) => th.fg("border", "│") + pad(s) + th.fg("border", "│");
		const rule = (title: string, left: string, right: string) => {
			const t = title ? ` ${title} ` : "";
			return th.fg("border", left + t + "─".repeat(Math.max(0, inner - visibleWidth(t))) + right);
		};
		const H = this.height();
		const out: string[] = [];

		if (this.mode === "list") {
			const items = this.source.items();
			this.selected = Math.min(this.selected, Math.max(0, items.length - 1));
			out.push(rule(th.fg("accent", this.source.title), "╭", "╮"));
			if (items.length === 0) out.push(row(` ${th.fg("dim", this.source.empty)}`));
			const room = H - 4;
			const start = Math.max(0, Math.min(this.selected - Math.floor(room / 2), items.length - room));
			items.slice(start, start + room).forEach((item, i) => {
				const sel = start + i === this.selected;
				out.push(row(`${sel ? th.fg("accent", " ▶ ") : "   "}${item.line(th)}`));
			});
			out.push(rule("", "├", "┤"));
			const stop = items[this.selected]?.stop?.label;
			out.push(row(th.fg("dim", ` ↑↓ select · Enter open${stop ? ` · k ${stop}` : ""} · Esc close`)));
			out.push(rule("", "╰", "╯"));
			return out;
		}

		const item = this.current();
		if (!item) {
			this.mode = "list";
			return this.render(width);
		}
		const header = item.header(th);
		const bodyRoom = Math.max(3, H - header.length - 5);
		const lines = item.body().flatMap((l) => wrapTextWithAnsi(cleanLine(l), inner - 1));
		const maxTop = Math.max(0, lines.length - bodyRoom);
		if (this.following) this.top = maxTop;
		this.top = Math.min(this.top, maxTop);
		if (!this.following && this.top === maxTop && maxTop > 0) {
			// Scrolling down to the end resumes following.
			this.following = true;
		}

		out.push(rule(th.fg("accent", this.source.title), "╭", "╮"));
		for (const h of header) out.push(row(` ${h}`));
		out.push(rule("", "├", "┤"));
		const visible = lines.slice(this.top, this.top + bodyRoom);
		for (const l of visible) out.push(row(` ${l}`));
		for (let i = visible.length; i < bodyRoom; i++) out.push(row(""));
		out.push(rule("", "├", "┤"));
		const pos = lines.length ? `${this.top + 1}-${Math.min(lines.length, this.top + bodyRoom)}/${lines.length}` : "0/0";
		const follow = this.following ? th.fg("success", "following") : th.fg("dim", "paused (f/G to follow)");
		const stop = item.stop ? ` · k ${item.stop.label}` : "";
		out.push(row(th.fg("dim", ` ${pos} · `) + follow + th.fg("dim", ` · ↑↓ PgUp PgDn g G${stop} · Esc back`)));
		out.push(rule("", "╰", "╯"));
		return out;
	}

	invalidate(): void {}

	dispose(): void {
		clearInterval(this.timer);
	}
}

/** Open the panel as an overlay. Falls back to a text notice when there is no TUI (print/RPC mode). */
export async function openPanel(ctx: ExtensionContext, source: PanelSource, initialKey?: string): Promise<void> {
	if (!ctx.hasUI || ctx.mode !== "tui") {
		const items = source.items();
		ctx.ui.notify(items.length ? items.map((i) => i.key).join("\n") : source.empty, "info");
		return;
	}
	await ctx.ui.custom<void>((tui, theme, _kb, done) => new Panel(tui, theme, source, () => done(undefined), initialKey), {
		overlay: true,
		overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" },
	});
}
