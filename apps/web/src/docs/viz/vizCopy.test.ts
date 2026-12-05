import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PROTECTION_PRESETS } from "@/lib/protections";
import { PermissionCardViz } from "./PermissionCardViz";
import { PRICE_CHECK_SPREAD_OPTIONS, PriceCheckViz } from "./PriceCheckViz";
import { TradeJourneyViz } from "./TradeJourneyViz";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&");

describe("docs visualizations use the price check glossary", () => {
  it("states each preset as the pair total, twice the per-token spread", () => {
    expect(PRICE_CHECK_SPREAD_OPTIONS.map((option) => option.pairPct)).toEqual(
      PROTECTION_PRESETS.map((preset) => (preset.maxSpreadBps * 2) / 100),
    );
    expect(PRICE_CHECK_SPREAD_OPTIONS.map((option) => option.label)).toEqual(["Strict 1%", "Standard 2%", "Relaxed 4%"]);
  });

  it("renders the price check, journey, and permission card without gap or floor wording", () => {
    const price = text(renderToStaticMarkup(createElement(PriceCheckViz)));
    expect(price).toContain("Test the price check");
    expect(price).toContain("2% SPREAD");
    expect(price).toContain("within your 2% spread for the pair. That is 1% per token.");
    const journey = text(renderToStaticMarkup(createElement(TradeJourneyViz)));
    const card = text(renderToStaticMarkup(createElement(PermissionCardViz)));
    for (const visible of [price, journey, card]) {
      expect(visible).not.toMatch(/\bgap\b|\bfloor\b|major crypto shock|\brunner\b/i);
      expect(visible).not.toMatch(/[()—]/);
    }
  });

  it("states a passing trade's outcome once, in the final box", () => {
    const journey = text(renderToStaticMarkup(createElement(TradeJourneyViz)));
    expect(journey).toContain("Trade executed inside your vault.");
    expect(journey).not.toContain("Executed. The bought tokens stay inside your vault");
    expect(journey).not.toContain("Approved swaps settle straight into your vault");
  });
});
