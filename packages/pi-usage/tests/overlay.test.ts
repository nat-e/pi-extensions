import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatReset, UsageOverlay, type UsageOverlayOptions } from "../src/overlay.ts";

// Tests read plain text: the theme only needs to pass it through.
const PLAIN_THEME: UsageOverlayOptions["theme"] = { fg: (_color, text) => text, bold: (text) => text };
const NOW = new Date(2026, 11, 21, 13, 20);
function minutesLater(minutes: number): Date {
  return new Date(NOW.getTime() + minutes * 60_000);
}

function overlay(options: Partial<UsageOverlayOptions> = {}): UsageOverlay {
  return new UsageOverlay({
    titles: ["Claude", "ChatGPT", "Google"],
    supportedServices: ["Claude", "ChatGPT", "Google"],
    theme: PLAIN_THEME,
    keybindings: { matches: (data, keybinding) => keybinding === "tui.select.cancel" && data === "\x1b" },
    onClose: () => {},
    now: () => NOW,
    ...options,
  });
}

function filledOverlay(): UsageOverlay {
  const view = overlay();
  view.setReport(0, {
    status: "ok",
    windows: [
      { label: "Session", usedPercent: 48, resetsAt: minutesLater(134) },
      { label: "Week", usedPercent: 100, resetsAt: minutesLater(4 * 24 * 60 + 100) },
    ],
  });
  view.setReport(2, { status: "error", message: "Login expired: run /login google" });
  return view;
}

describe("formatReset", () => {
  it("counts down minutes and hours with the local time", () => {
    assert.equal(formatReset(minutesLater(38), NOW), "in 38m · 13:58");
    assert.equal(formatReset(minutesLater(134), NOW), "in 2h 14m · 15:34");
    assert.equal(formatReset(minutesLater(180), NOW), "in 3h · 16:20");
    assert.equal(formatReset(new Date(NOW.getTime() + 30_000), NOW), "in 1m · 13:20");
  });

  it("adds the weekday when more than a day away", () => {
    assert.equal(formatReset(new Date(2026, 11, 24, 9, 0), NOW), "in 2d · Thu 09:00");
    assert.equal(formatReset(minutesLater(24 * 60), NOW), "in 1d · Tue 13:20");
  });

  it("shows a past reset as now and a missing one as nothing", () => {
    assert.equal(formatReset(minutesLater(-5), NOW), "now");
    assert.equal(formatReset(NOW, NOW), "now");
    assert.equal(formatReset(undefined, NOW), "");
  });
});

describe("UsageOverlay", () => {
  it("shows each section's windows, loading state and errors", () => {
    const lines = filledOverlay().render(72);
    assert.deepEqual(lines, [
      "╭─ Usage ──────────────────────────────────────────────────────────────╮",
      "│                                                                      │",
      "│  Claude                                                              │",
      "│  Session  ██████████░░░░░░░░░░   48% used   in 2h 14m · 15:34        │",
      "│  Week     ████████████████████  100% used   in 4d · Fri 15:00        │",
      "│                                                                      │",
      "│  ChatGPT                                                             │",
      "│  Loading…                                                            │",
      "│                                                                      │",
      "│  Google                                                              │",
      "│  Login expired: run /login google                                    │",
      "│                                                                      │",
      "╰────────────────────────────────────────────────────────── Esc close ─╯",
    ]);
  });

  it("lists the supported services when there's nothing to show", () => {
    const lines = overlay({ titles: [] }).render(72);
    assert.ok(lines.some((line) => line.includes("No subscription logins with usage data.")));
    assert.ok(lines.some((line) => line.includes("Supported: Claude, ChatGPT, Google.")));
  });

  it("shrinks the bar first and never exceeds the width", () => {
    const view = filledOverlay();
    assert.ok(view.render(56).includes("│  Session  █████░░░░░   48% used   in 2h 14m · 15:34  │"));
    for (let width = 1; width <= 100; width++) {
      for (const line of view.render(width)) {
        assert.ok(visibleWidth(line) <= width, `width ${width}: ${line}`);
      }
    }
  });

  it("closes on Esc, q and Ctrl+C", () => {
    for (const key of ["\x1b", "q", "\x03"]) {
      let closed = false;
      overlay({
        onClose: () => {
          closed = true;
        },
      }).handleInput(key);
      assert.ok(closed, JSON.stringify(key));
    }
    let closed = false;
    overlay({
      onClose: () => {
        closed = true;
      },
    }).handleInput("x");
    assert.equal(closed, false);
  });
});
