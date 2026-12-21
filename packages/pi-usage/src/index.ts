import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { OVERLAY_WIDTH, UsageOverlay } from "./overlay.ts";
import { loadReport, type ReportDeps } from "./report.ts";
import { SERVICES } from "./services/index.ts";
import { findTargets } from "./targets.ts";

/** Registers /usage, which shows how much of each subscription's limits is used. */
export default function (pi: ExtensionAPI) {
  pi.registerCommand("usage", {
    description: "Show how much of your Claude, ChatGPT and Google subscription limits you've used",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/usage needs Pi's interactive mode", "error");
        return;
      }

      const targets = findTargets(ctx.modelRegistry, SERVICES);
      const deps: ReportDeps = {
        getProviderAuth: (provider) => ctx.modelRegistry.getProviderAuth(provider),
        fetch: (input, init) => fetch(input, init),
      };
      // Closing the overlay aborts pending requests and drops results that arrive later.
      const closed = new AbortController();
      try {
        await ctx.ui.custom<void>(
          (tui, theme, keybindings, done) => {
            const overlay = new UsageOverlay({
              titles: targets.map((target) => target.title),
              supportedServices: SERVICES.map((service) => service.name),
              theme,
              keybindings,
              onClose: () => {
                closed.abort();
                done();
              },
            });
            targets.forEach((target, index) => {
              void loadReport(target, deps, closed.signal).then((report) => {
                if (closed.signal.aborted) return;
                overlay.setReport(index, report);
                tui.requestRender();
              });
            });
            return overlay;
          },
          { overlay: true, overlayOptions: { width: OVERLAY_WIDTH, maxHeight: "90%", margin: 1 } },
        );
      } finally {
        closed.abort();
      }
    },
  });
}
