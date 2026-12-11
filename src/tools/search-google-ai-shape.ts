import { type Detail } from "../detail.js";
import { asObj, asRows, round3 } from "./search-performance-shape.js";

/**
 * Response shaping for `search_google_ai` — a pure function over the raw
 * `GoogleAiSummary` JSON (PostKing `types/search-performance-ai.ts`).
 * short  = totals + previous + bySurface + top 5 pages + probe counts.
 * medium = short + `limit` pages (with classic numbers/deltas) + probe samples + weekly series.
 * full   = the raw API shape (daily timeseries included, capped to the latest `limit` points).
 */

function metrics(v: unknown): Record<string, unknown> {
  const m = asObj(v);
  return { clicks: m.clicks, impressions: m.impressions, ctr: round3(m.ctr) };
}

function totals(v: unknown): Record<string, unknown> {
  const t = asObj(v);
  return { ai: metrics(t.ai), classic: metrics(t.classic), aiShareOfImpressions: round3(t.aiShareOfImpressions) };
}

function pageRow(r: Record<string, unknown>, detail: Detail): Record<string, unknown> {
  const base = { page: r.page, aiImpressions: r.aiImpressions, aiClicks: r.aiClicks, aiCtr: round3(r.aiCtr), aiShare: round3(r.aiShare) };
  if (detail === "short") return base;
  return {
    ...base,
    contentAssetId: r.contentAssetId,
    classicImpressions: r.classicImpressions,
    classicClicks: r.classicClicks,
    aiImpressionsDelta: r.aiImpressionsDelta,
    classicClicksDelta: r.classicClicksDelta,
  };
}

function probe(v: unknown, detail: Detail): Record<string, unknown> {
  const p = asObj(v);
  const out: Record<string, unknown> = {
    probeCitedPages: p.probeCitedPages,
    gscAiPages: p.gscAiPages,
    both: p.both,
    probeOnly: p.probeOnly,
    gscOnly: p.gscOnly,
    agreement: p.agreement === null ? null : round3(p.agreement),
  };
  if (detail !== "short") out.samples = p.samples;
  return out;
}

/** Sum daily points into Monday-anchored weekly buckets (ISO yyyy-mm-dd, UTC). */
function weekly(points: Record<string, unknown>[]): Record<string, unknown>[] {
  const buckets = new Map<string, { date: string; aiClicks: number; aiImpressions: number; classicClicks: number; classicImpressions: number }>();
  for (const p of points) {
    const d = new Date(`${String(p.date)}T00:00:00.000Z`);
    if (Number.isNaN(d.getTime())) continue;
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const key = d.toISOString().slice(0, 10);
    const b = buckets.get(key) ?? { date: key, aiClicks: 0, aiImpressions: 0, classicClicks: 0, classicImpressions: 0 };
    b.aiClicks += Number(p.aiClicks) || 0;
    b.aiImpressions += Number(p.aiImpressions) || 0;
    b.classicClicks += Number(p.classicClicks) || 0;
    b.classicImpressions += Number(p.classicImpressions) || 0;
    buckets.set(key, b);
  }
  return [...buckets.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

export function shapeGoogleAi(data: unknown, opts: { days: number; limit: number; detail: Detail }): Record<string, unknown> {
  const { limit, detail } = opts;
  const raw = asObj(data);
  const pages = asRows(raw.topPages);
  const pageCap = detail === "short" ? Math.min(5, limit) : limit;

  if (detail === "full") {
    return { ...raw, topPages: pages.slice(0, limit), timeseries: asRows(raw.timeseries).slice(-limit) };
  }

  const out: Record<string, unknown> = {
    hasData: raw.hasData,
    days: opts.days,
    window: raw.window,
    dataFloor: raw.dataFloor,
    windowClampedToFloor: raw.windowClampedToFloor,
    totals: totals(raw.totals),
    previousTotals: totals(raw.previousTotals),
    previousComparable: raw.previousComparable,
    bySurface: asRows(raw.bySurface).map((s) => ({ surface: s.surface, ...metrics(s) })),
    topPages: pages.slice(0, pageCap).map((r) => pageRow(r, detail)),
    probe: probe(raw.probe, detail),
  };
  if (pages.length > pageCap) {
    out.topPagesTotal = pages.length;
    out.truncated = true;
  }
  if (detail === "medium") out.timeseriesWeekly = weekly(asRows(raw.timeseries));
  if (raw.hasData === false) {
    out.note = "No Google AI Overviews / AI Mode data yet for this brand. Needs a connected Google Search Console website property; Google serves AI data from 2026-05-18 and PostKing backfills it after connect.";
  }
  return out;
}
