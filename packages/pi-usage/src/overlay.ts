import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { UsageReport } from "./report.ts";
import type { UsageWindow } from "./services/service.ts";

/** The overlay's width when the pane is wide enough. */
export const OVERLAY_WIDTH = 72;

const BAR_WIDTH = 20;
/** The narrowest bar shown: a narrower one no longer shows the share at a glance, so it's hidden. */
const MIN_BAR_WIDTH = 5;
const LABEL_WIDTH = 8;
const PERCENT_WIDTH = "100% used".length;
/** The space between a row's label and its bar, or its percentage when the bar is hidden. */
const LABEL_GAP = " ";
/** The space between a row's bar and its percentage. */
const BAR_GAP = "  ";
/** The space between a row's percentage and its reset time. */
const RESET_GAP = "   ";
const PADDING = "  ";
const MINUTE_MS = 60_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The overlay's sections, look and keys, and the callback that closes it. */
export interface UsageOverlayOptions {
  /** One section title per target, in order. */
  titles: readonly string[];
  /** The service names listed when there's nothing to show. */
  supportedServices: readonly string[];
  theme: Pick<Theme, "fg" | "bold">;
  keybindings: Pick<KeybindingsManager, "matches">;
  /** Called on Esc, q or Ctrl+C. */
  onClose: () => void;
  /** Returns the current time; replaced in tests. */
  now?: () => Date;
}

/** The /usage overlay: a card with a section per target, each "Loading…" until its report arrives. */
export class UsageOverlay implements Component {
  private readonly options: UsageOverlayOptions;
  private readonly theme: UsageOverlayOptions["theme"];
  private readonly reports: UsageReport[];

  constructor(options: UsageOverlayOptions) {
    this.options = options;
    this.theme = options.theme;
    this.reports = options.titles.map(() => ({ status: "loading" }));
  }

  /** Shows the report of the section at `index`. */
  setReport(index: number, report: UsageReport): void {
    this.reports[index] = report;
  }

  render(width: number): string[] {
    const contentWidth = Math.max(0, width - 2 - 2 * PADDING.length);
    const edge = (text: string) => this.theme.fg("borderAccent", text);
    const row = (content: string) => {
      const shown = truncateToWidth(content, contentWidth, "…");
      const fill = " ".repeat(Math.max(0, contentWidth - visibleWidth(shown)));
      return `${edge("│")}${PADDING}${shown}${fill}${PADDING}${edge("│")}`;
    };

    // A border line's rule fills the width its two ends leave.
    const border = (left: string, right: string) =>
      left + edge("─".repeat(Math.max(0, width - visibleWidth(left + right)))) + right;
    const top = border(edge("╭─ ") + this.theme.bold(this.theme.fg("accent", "Usage")) + edge(" "), edge("╮"));
    const bottom = border(edge("╰"), this.theme.fg("dim", " Esc close") + edge(" ─╯"));
    const lines = [top, row(""), ...this.body(contentWidth).map(row), bottom];
    return lines.map((line) => truncateToWidth(line, width, ""));
  }

  handleInput(data: string): void {
    if (
      this.options.keybindings.matches(data, "tui.select.cancel") ||
      matchesKey(data, "q") ||
      matchesKey(data, "ctrl+c")
    ) {
      this.options.onClose();
    }
  }

  invalidate(): void {}

  /** Returns the lines inside the border, each at most `width` wide once truncated. */
  private body(width: number): string[] {
    if (this.options.titles.length === 0) {
      return [
        "No subscription logins with usage data.",
        this.theme.fg("muted", `Supported: ${this.options.supportedServices.join(", ")}.`),
        "",
      ];
    }

    const now = this.options.now?.() ?? new Date();
    const resets = new Map<UsageWindow, string>();
    for (const report of this.reports) {
      if (report.status !== "ok") continue;
      for (const window of report.windows) {
        resets.set(window, formatReset(window.resetsAt, now));
      }
    }
    // One bar width for every row keeps the columns aligned. The bar shrinks first on narrow panes.
    const widestReset = Math.max(0, ...[...resets.values()].map((reset) => reset.length));
    const fixedWidth =
      LABEL_WIDTH +
      LABEL_GAP.length +
      BAR_GAP.length +
      PERCENT_WIDTH +
      (widestReset > 0 ? RESET_GAP.length + widestReset : 0);
    const barWidth = width - fixedWidth >= MIN_BAR_WIDTH ? Math.min(BAR_WIDTH, width - fixedWidth) : 0;

    return this.options.titles.flatMap((title, index) => {
      const report = this.reports[index];
      const lines =
        report.status === "ok"
          ? report.windows.map((window) => this.windowRow(window, barWidth, resets.get(window) ?? ""))
          : [this.theme.fg("muted", report.status === "loading" ? "Loading…" : report.message)];
      return [this.theme.bold(this.theme.fg("accent", title)), ...lines, ""];
    });
  }

  private windowRow(window: UsageWindow, barWidth: number, reset: string): string {
    const filled = Math.round((window.usedPercent / 100) * barWidth);
    const color = window.usedPercent >= 90 ? "error" : window.usedPercent >= 70 ? "warning" : "success";
    const bar = this.theme.fg(color, "█".repeat(filled)) + this.theme.fg("dim", "░".repeat(barWidth - filled));
    const percent = `${window.usedPercent}% used`.padStart(PERCENT_WIDTH);
    return [
      window.label.padEnd(LABEL_WIDTH),
      LABEL_GAP,
      barWidth > 0 ? bar + BAR_GAP : "",
      percent,
      reset ? RESET_GAP + reset : "",
    ].join("");
  }
}

/**
 * Returns when a window resets: a countdown and the local time, with the
 * weekday when it's more than a day away. Empty when the window hasn't started.
 */
export function formatReset(resetsAt: Date | undefined, now: Date): string {
  if (!resetsAt) return "";
  const minutes = Math.ceil((resetsAt.getTime() - now.getTime()) / MINUTE_MS);
  if (minutes <= 0) return "now";

  const time = `${String(resetsAt.getHours()).padStart(2, "0")}:${String(resetsAt.getMinutes()).padStart(2, "0")}`;
  const days = Math.floor(minutes / (24 * 60));
  if (days >= 1) return `in ${days}d · ${WEEKDAYS[resetsAt.getDay()]} ${time}`;
  const hours = Math.floor(minutes / 60);
  const countdown = hours === 0 ? `${minutes}m` : `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `in ${countdown} · ${time}`;
}
