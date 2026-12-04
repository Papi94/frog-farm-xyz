import { describe, expect, it } from "vitest";
import vectors from "../../../../../schemas/reports/render-vectors.json";
import { formatReportField, renderCatalogReason, renderPlanCatalogLine } from "./catalog";
import type { ReportReason } from "./payload";

describe("shared Go render vectors", () => {
  it.each(vectors.cases)("$name", (entry) => {
    const reason = entry.reason as ReportReason;
    const sentence = entry.plan ? renderPlanCatalogLine(entry.plan, reason.fields) : renderCatalogReason(reason, entry.strategy);
    expect(Buffer.from(sentence)).toEqual(Buffer.from(entry.want));
  });
});

it("preserves probability precision and truncates fractional cents like the Go formatter", () => {
  expect(formatReportField({ key: "p", kind: "prob", value: "5499" })).toBe("0.5499");
  expect(formatReportField({ key: "p", kind: "prob", value: "10000" })).toBe("1.00");
  expect(formatReportField({ key: "p", kind: "price-e8", value: "-110999999" })).toBe("-$1.10");
});
