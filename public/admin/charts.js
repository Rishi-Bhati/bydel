// Bydel admin charts (design 20.10). Marks get CSS classes, never colours, so a theme switch recolours them
// without a redraw. Every chart has a text alternative and every number is also written out.

import { el, svg } from "./ui.js";

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
const fmt = (n) => Number(n || 0).toLocaleString("en-US");
const fmt1 = (n) => (Math.round(n * 10) / 10).toLocaleString("en-US", { maximumFractionDigits: 1 });

function runTween(animate, onFrame, duration = 450) {
  if (!animate || reducedMotion()) { onFrame(1); return; }
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    onFrame(1 - Math.pow(1 - t, 3));
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** Count a figure up once (450ms); renders the final value at once with reduced motion. */
export function animateNumber(node, target, { animate = true } = {}) {
  if (target === null || target === undefined) { node.textContent = "—"; return; }
  const finalVal = Number(target) || 0;
  if (!animate || reducedMotion() || finalVal === 0) { node.textContent = fmt(finalVal); return; }
  runTween(true, (k) => { node.textContent = fmt(Math.round(finalVal * k)); });
}

/** Trailing 7-day mean (fewer days at the start of the window). */
export function movingAverage(values, span = 7) {
  return values.map((_, i) => {
    const from = Math.max(0, i - span + 1);
    const slice = values.slice(from, i + 1);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  });
}

function niceMax(v) {
  if (v <= 4) return 4;
  const steps = [5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100];
  for (const s of steps) if (v <= s) return s;
  const mag = Math.pow(10, Math.floor(Math.log10(v)));
  return Math.ceil(v / mag) * mag;
}

/**
 * Sparkline: values as a line with a faint area and an end dot. Width follows the container (viewBox scales,
 * stroke stays 1.5px via vector-effect).
 */
export function sparkline(values, { label } = {}) {
  const w = 160, h = 30, pad = 2.5;
  const node = svg("svg", { class: "spark", viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: "none", role: "img", "aria-label": label || "Trend" });
  if (!values.length) return node;
  const max = Math.max(...values), min = Math.min(...values);
  const span = max - min || 1;
  const x = (i) => (values.length === 1 ? w : (i / (values.length - 1)) * w);
  const y = (v) => h - pad - ((v - min) / span) * (h - pad * 2);
  const pts = values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  node.appendChild(svg("path", { class: "spark-area", d: `M0,${h} L${pts.join(" L")} L${w},${h} Z` }));
  node.appendChild(svg("polyline", { class: "spark-line", points: pts.join(" "), "vector-effect": "non-scaling-stroke" }));
  return node;
}

/** Dot for the sparkline end, drawn in HTML so it stays round when the SVG stretches. */
export function sparkWithEnd(values, opts) {
  const wrap = el("div", { style: "position:relative" });
  const line = sparkline(values, opts);
  wrap.appendChild(line);
  if (values.length) {
    const max = Math.max(...values), min = Math.min(...values);
    const span = max - min || 1;
    const top = 12 + 30 - 2.5 - ((values[values.length - 1] - min) / span) * 25;
    wrap.appendChild(el("span", { "aria-hidden": "true", style: `position:absolute;right:-3px;top:${(top - 3).toFixed(1)}px;width:6px;height:6px;border-radius:50%;background:var(--ok)` }));
  }
  return wrap;
}

/**
 * Daily signups: tick bars with rounded caps, a dashed magenta 7-day average and a glowing dot on today.
 * Draws at the container's real width (crisp text and strokes) and redraws when the width changes.
 * Fills legendEl (Total, 7-day avg, Today) and uses readoutEl for the hovered or focused day.
 */
export function renderSignupsChart(container, series, { animate = true, legendEl, readoutEl } = {}) {
  const data = Array.isArray(series) ? series : [];
  const values = data.map((d) => Number(d.n) || 0);
  const avg = movingAverage(values);
  const total = values.reduce((a, b) => a + b, 0);
  const todayN = values[values.length - 1] ?? 0;
  const lastAvg = avg[avg.length - 1] ?? 0;

  if (legendEl) {
    legendEl.replaceChildren(
      el("span", { class: "legend-item" }, el("span", { class: "legend-swatch", "aria-hidden": "true" }), "Total ", el("b", {}, fmt(total))),
      el("span", { class: "legend-item" }, el("span", { class: "legend-swatch is-avg", "aria-hidden": "true" }), "7-day avg ", el("b", {}, fmt1(lastAvg))),
      el("span", { class: "legend-item" }, el("span", { class: "legend-swatch is-today", "aria-hidden": "true" }), "Today ", el("b", {}, fmt(todayN))),
    );
  }
  const defaultReadout = () => {
    if (!readoutEl) return;
    readoutEl.replaceChildren(`${fmt(total)} signups in ${data.length} days · `, el("span", {}, "point at a day for its count"));
  };
  defaultReadout();

  if (!data.length) {
    container.replaceChildren(el("p", { class: "prose-note" }, "No signups in this window yet."));
    return;
  }

  let lastWidth = 0;
  const draw = (withAnimation) => {
    const width = Math.max(280, Math.round(container.clientWidth || 680));
    if (Math.abs(width - lastWidth) < 2 && !withAnimation) return;
    lastWidth = width;
    const narrow = width < 520;
    const height = narrow ? 168 : 208;
    const padL = 2, padR = 30, padT = 18, padB = 26;
    const plotW = width - padL - padR, plotH = height - padT - padB, baseY = padT + plotH;
    const max = niceMax(Math.max(...values, ...avg));
    const slot = plotW / data.length;
    const sw = Math.max(1.5, Math.min(4, slot * 0.34));
    const xAt = (i) => padL + slot * (i + 0.5);
    const yAt = (v) => baseY - (v / max) * plotH;

    const root = svg("svg", { class: "chart-svg", width, height, viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": `Daily signups over ${data.length} days: ${total} in total, ${todayN} today, 7-day average ${fmt1(lastAvg)}` });

    for (const lvl of [max / 2, max]) {
      const y = Math.round(yAt(lvl)) + 0.5;
      root.appendChild(svg("line", { class: "cx-grid", x1: padL, x2: padL + plotW, y1: y, y2: y }));
      root.appendChild(svg("text", { class: "cx-axis", x: width, y: y + 3.5, "text-anchor": "end" })).textContent = fmt(lvl);
    }
    root.appendChild(svg("line", { class: "cx-base", x1: padL, x2: padL + plotW, y1: baseY + 0.5, y2: baseY + 0.5 }));
    root.appendChild(svg("text", { class: "cx-axis", x: width, y: baseY + 3.5, "text-anchor": "end" })).textContent = "0";

    const ticks = [];
    data.forEach((pt, i) => {
      const v = values[i];
      const isToday = i === data.length - 1;
      const x = xAt(i);
      const top = v > 0 ? Math.min(baseY - sw, yAt(v) + sw / 2) : baseY - 1.5;
      const line = svg("line", {
        class: `cx-tick${v === 0 ? " is-zero" : ""}${isToday ? " is-today" : ""}`,
        x1: x, x2: x, y1: baseY - sw / 2, y2: baseY - sw / 2,
        "stroke-width": v === 0 ? Math.max(1.5, sw * 0.6) : sw,
      });
      root.appendChild(line);
      ticks.push({ line, top, from: baseY - sw / 2 });
    });

    // 7-day average, dashed
    const avgPts = avg.map((a, i) => `${xAt(i).toFixed(1)},${yAt(a).toFixed(1)}`).join(" ");
    const avgLine = svg("polyline", { class: "cx-avg", points: avgPts });
    root.appendChild(avgLine);

    // Today: glowing dot at the top of the last tick
    const tx = xAt(data.length - 1);
    const ty = todayN > 0 ? yAt(todayN) : baseY - 1.5;
    const halo = svg("circle", { class: "cx-today-halo", cx: tx, cy: ty, r: 9 });
    const dot = svg("circle", { class: "cx-today", cx: tx, cy: ty, r: 3.6 });
    root.appendChild(halo);
    root.appendChild(dot);

    // x labels: first and last day (and the middle when wide)
    const labelIdx = narrow ? [0, data.length - 1] : [0, Math.floor((data.length - 1) / 2), data.length - 1];
    labelIdx.forEach((i, k) => {
      const anchor = k === 0 ? "start" : k === labelIdx.length - 1 ? "end" : "middle";
      const x = k === 0 ? padL : k === labelIdx.length - 1 ? padL + plotW : xAt(i);
      root.appendChild(svg("text", { class: "cx-axis", x, y: height - 6, "text-anchor": anchor })).textContent = data[i].day;
    });

    // Hit areas: hover and keyboard focus show the day in the readout
    data.forEach((pt, i) => {
      const v = values[i];
      const hit = svg("rect", { class: "cx-hit", x: padL + slot * i, y: padT - 6, width: Math.max(slot, 1), height: plotH + 10, tabindex: i === data.length - 1 ? "0" : "-1", role: "img", "aria-label": `${pt.day}: ${v} ${v === 1 ? "signup" : "signups"}, 7-day average ${fmt1(avg[i])}` });
      const on = () => {
        ticks.forEach((t, j) => t.line.classList.toggle("is-hover", j === i && j !== data.length - 1));
        if (readoutEl) readoutEl.replaceChildren(el("b", {}, pt.day), ` · ${v} ${v === 1 ? "signup" : "signups"} · 7-day avg ${fmt1(avg[i])}${i === data.length - 1 ? " · today" : ""}`);
      };
      const off = () => { ticks[i].line.classList.remove("is-hover"); defaultReadout(); };
      hit.addEventListener("pointerenter", on);
      hit.addEventListener("pointerleave", off);
      hit.addEventListener("focus", on);
      hit.addEventListener("blur", off);
      // Arrow keys walk the days; only one day is in the tab order at a time
      hit.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const hits = root.querySelectorAll(".cx-hit");
        const next = hits[Math.max(0, Math.min(hits.length - 1, i + (e.key === "ArrowLeft" ? -1 : 1)))];
        hits.forEach((h) => h.setAttribute("tabindex", "-1"));
        next.setAttribute("tabindex", "0");
        next.focus();
      });
      root.appendChild(hit);
    });

    container.replaceChildren(root);

    if (withAnimation && !reducedMotion()) {
      avgLine.style.opacity = "0";
      dot.style.opacity = "0";
      halo.style.opacity = "0";
    }
    runTween(withAnimation, (k) => {
      for (const t of ticks) t.line.setAttribute("y2", (t.from - (t.from - t.top) * k).toFixed(2));
      if (k === 1) { avgLine.style.opacity = ""; dot.style.opacity = ""; halo.style.opacity = ""; }
    });
  };

  draw(animate);
  if ("ResizeObserver" in window) {
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (!container.isConnected) { ro.disconnect(); return; }
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => draw(false));
    });
    ro.observe(container);
  }
}

/**
 * Thin horizontal bars with the value written at the end.
 * rows: [{ label, value, tone, note, mono }]; widths are relative to max (default: the largest value).
 */
export function barRows(rows, { max, animate = true, label } = {}) {
  const top = Math.max(1, max ?? Math.max(...rows.map((r) => r.value || 0)));
  const fills = [];
  const node = el(
    "div",
    { class: "bars", role: "list", "aria-label": label },
    rows.map((r) => {
      const fill = el("span", { class: `bar-fill${r.tone ? ` is-${r.tone}` : ""}` });
      fills.push([fill, r.value > 0 ? Math.max(1.5, (r.value / top) * 100) : 0]);
      return el(
        "div",
        { class: "bar-row", role: "listitem" },
        el("span", { class: `bar-label${r.mono ? " mono" : ""}` }, r.label),
        el("span", { class: "bar-track", "aria-hidden": "true" }, fill),
        el("span", { class: "bar-value" }, fmt(r.value), r.note ? el("small", {}, ` · ${r.note}`) : null),
      );
    }),
  );
  const apply = () => fills.forEach(([f, w]) => { f.style.width = `${w.toFixed(2)}%`; });
  if (animate && !reducedMotion()) requestAnimationFrame(() => requestAnimationFrame(apply));
  else { fills.forEach(([f]) => { f.style.transition = "none"; }); apply(); }
  return node;
}

/** Two parts of one whole (beta preference against stable-only), with written values. */
export function splitBar({ beta = 0, stable = 0 }) {
  const total = beta + stable;
  const betaPct = total > 0 ? Math.round((beta / total) * 100) : 0;
  const stablePct = total > 0 ? 100 - betaPct : 0;
  return el(
    "div",
    { role: "img", "aria-label": `Channel preference: ${beta} beta (${betaPct}%), ${stable} stable (${stablePct}%)` },
    el("div", { class: "splitbar-legend", "aria-hidden": "true" }, el("span", { class: "is-beta" }, `beta · ${fmt(beta)} · ${betaPct}%`), el("span", {}, `stable · ${fmt(stable)} · ${stablePct}%`)),
    el(
      "div",
      { class: "splitbar", "aria-hidden": "true" },
      total > 0 ? el("span", { class: "is-beta", style: `flex-grow:${beta}` }) : null,
      el("span", { style: `flex-grow:${total > 0 ? stable : 1}` }),
    ),
  );
}

/** Capacity as a row of segments: a visible structure that reads at a glance. */
export function meterTicks(used, limit, { segments = 30 } = {}) {
  const ratio = limit > 0 ? Math.min(1, used / limit) : 0;
  const on = used > 0 ? Math.max(1, Math.round(ratio * segments)) : 0;
  const node = el("div", { class: `meter-ticks${used >= limit ? " is-full" : ""}`, style: `--n:${segments}`, role: "img", "aria-label": `${used} of ${limit} sends used today` });
  for (let i = 0; i < segments; i++) node.appendChild(el("span", { class: i < on ? "is-on" : "" }));
  return node;
}

/**
 * Hourly security chart (S5): signups as ticks above the line, refused requests as red ticks below it,
 * confirmations as green dots on the signup ticks. series: [{ hour, signups, confirmed, blocked }].
 */
export function renderHourlyChart(container, series, { legendEl, readoutEl } = {}) {
  const data = Array.isArray(series) ? series : [];
  const sum = (k) => data.reduce((a, p) => a + (Number(p[k]) || 0), 0);
  const totals = { signups: sum("signups"), confirmed: sum("confirmed"), blocked: sum("blocked") };
  const hourLabel = (h) => `${h.slice(5, 10)} ${h.slice(11, 13)}:00`;
  if (legendEl) {
    legendEl.replaceChildren(
      el("span", { class: "legend-item" }, el("span", { class: "legend-swatch", "aria-hidden": "true" }), "Signups ", el("b", {}, fmt(totals.signups))),
      el("span", { class: "legend-item" }, el("span", { class: "legend-swatch is-ok", "aria-hidden": "true" }), "Confirmed ", el("b", {}, fmt(totals.confirmed))),
      el("span", { class: "legend-item" }, el("span", { class: "legend-swatch is-fail", "aria-hidden": "true" }), "Refused ", el("b", {}, fmt(totals.blocked))),
    );
  }
  const defaultReadout = () => readoutEl?.replaceChildren(`${data.length} hours · `, el("span", {}, "point at an hour for its counts"));
  defaultReadout();
  if (!data.length) { container.replaceChildren(el("p", { class: "prose-note" }, "No requests in this window.")); return; }

  let lastWidth = 0;
  const draw = () => {
    const width = Math.max(280, Math.round(container.clientWidth || 680));
    if (Math.abs(width - lastWidth) < 2) return;
    lastWidth = width;
    const narrow = width < 520;
    const height = narrow ? 190 : 230;
    const padL = 2, padR = 30, padT = 14, padB = 24;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const upH = plotH * 0.68, downH = plotH - upH - 8;
    const baseY = padT + upH;
    const maxUp = niceMax(Math.max(1, ...data.map((p) => Math.max(p.signups || 0, p.confirmed || 0))));
    const maxDown = niceMax(Math.max(1, ...data.map((p) => p.blocked || 0)));
    const slot = plotW / data.length;
    const sw = Math.max(1, Math.min(4, slot * 0.5));
    const xAt = (i) => padL + slot * (i + 0.5);
    const root = svg("svg", { class: "chart-svg", width, height, viewBox: `0 0 ${width} ${height}`, role: "group", "aria-label": `Hourly public signups over ${data.length} hours: ${totals.signups} signups, ${totals.confirmed} confirmed, ${totals.blocked} refused` });
    const gridUp = baseY - upH;
    root.appendChild(svg("line", { class: "cx-grid", x1: padL, x2: padL + plotW, y1: Math.round(gridUp) + 0.5, y2: Math.round(gridUp) + 0.5 }));
    root.appendChild(svg("text", { class: "cx-axis", x: width, y: gridUp + 3.5, "text-anchor": "end" })).textContent = fmt(maxUp);
    root.appendChild(svg("line", { class: "cx-base", x1: padL, x2: padL + plotW, y1: baseY + 0.5, y2: baseY + 0.5 }));
    root.appendChild(svg("text", { class: "cx-axis", x: width, y: baseY + 3.5, "text-anchor": "end" })).textContent = "0";
    // Refused requests hang below the baseline, but they are counts, never negative: the lower scale is
    // labelled with its (positive) maximum, and only when there is something refused to read against it.
    if (totals.blocked > 0) {
      root.appendChild(svg("text", { class: "cx-axis is-fail", x: width, y: baseY + 8 + downH, "text-anchor": "end" })).textContent = fmt(maxDown);
    }
    const ticks = [];
    data.forEach((p, i) => {
      const x = xAt(i);
      const up = svg("line", { class: `cx-tick${p.signups ? "" : " is-zero"}${i === data.length - 1 ? " is-today" : ""}`, x1: x, x2: x, y1: baseY - 1, y2: p.signups ? baseY - Math.max(2, (p.signups / maxUp) * upH) : baseY - 1.5, "stroke-width": sw });
      root.appendChild(up);
      if (p.blocked) root.appendChild(svg("line", { class: "cx-tick is-blocked", x1: x, x2: x, y1: baseY + 9, y2: baseY + 8 + Math.max(2, (p.blocked / maxDown) * downH), "stroke-width": sw }));
      if (p.confirmed) root.appendChild(svg("circle", { class: "cx-confirmed", cx: x, cy: baseY - (p.confirmed / maxUp) * upH, r: Math.max(1.6, Math.min(3, sw * 0.8)) }));
      ticks.push(up);
    });
    const labelIdx = narrow ? [0, data.length - 1] : [0, Math.floor((data.length - 1) / 2), data.length - 1];
    labelIdx.forEach((i, k) => {
      const anchor = k === 0 ? "start" : k === labelIdx.length - 1 ? "end" : "middle";
      const x = k === 0 ? padL : k === labelIdx.length - 1 ? padL + plotW : xAt(i);
      root.appendChild(svg("text", { class: "cx-axis", x, y: height - 5, "text-anchor": anchor })).textContent = hourLabel(data[i].hour);
    });
    data.forEach((p, i) => {
      const words = `${hourLabel(p.hour)} UTC: ${p.signups} signups, ${p.confirmed} confirmed, ${p.blocked} refused`;
      const hit = svg("rect", { class: "cx-hit", x: padL + slot * i, y: padT, width: Math.max(slot, 1), height: plotH, tabindex: i === data.length - 1 ? "0" : "-1", role: "img", "aria-label": words });
      const on = () => { ticks.forEach((t, j) => t.classList.toggle("is-hover", j === i)); readoutEl?.replaceChildren(el("b", {}, `${hourLabel(p.hour)} UTC`), ` · ${p.signups} signups · ${p.confirmed} confirmed · ${p.blocked} refused`); };
      const off = () => { ticks[i].classList.remove("is-hover"); defaultReadout(); };
      hit.addEventListener("pointerenter", on);
      hit.addEventListener("pointerleave", off);
      hit.addEventListener("focus", on);
      hit.addEventListener("blur", off);
      hit.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const hits = root.querySelectorAll(".cx-hit");
        const next = hits[Math.max(0, Math.min(hits.length - 1, i + (e.key === "ArrowLeft" ? -1 : 1)))];
        hits.forEach((h) => h.setAttribute("tabindex", "-1"));
        next.setAttribute("tabindex", "0");
        next.focus();
      });
      root.appendChild(hit);
    });
    container.replaceChildren(root);
  };
  draw();
  if ("ResizeObserver" in window) {
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (!container.isConnected) { ro.disconnect(); return; }
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(draw);
    });
    ro.observe(container);
  }
}

/**
 * Email volume over time (H18, design 21.2): stacked vertical ticks per bucket (hourly or daily)
 * by final state (delivered, no result yet, bounced/complained, failed/unknown), with campaign send
 * markers on the time axis. Marks use CSS classes only (strict CSP, theme-reactive).
 *
 * Every bar counts handed messages only, exactly like the "Handed" headline figure: the legend's
 * "Handed" total is the sum of the four states. In-flight messages (pending, sending, queued) are not
 * handed yet; the server leaves them out of the series and they are skipped here too.
 */
const IN_FLIGHT = new Set(["pending", "sending", "queued"]);

export function renderEmailVolumeChart(container, series, { granularity = "day", campaigns = [], legendEl, readoutEl } = {}) {
  const rows = Array.isArray(series) ? series : [];
  const byBucket = new Map();
  for (const r of rows) {
    if (IN_FLIGHT.has(r.status)) continue;
    const rawBucket = r.bucket === null || r.bucket === undefined || r.bucket === "" || r.bucket === "null" ? "Other" : String(r.bucket);
    let b = byBucket.get(rawBucket);
    if (!b) {
      b = { bucket: rawBucket, delivered: 0, handed: 0, bounced: 0, failed: 0, total: 0 };
      byBucket.set(rawBucket, b);
    }
    const n = Number(r.count) || 0;
    if (r.status === "delivered") b.delivered += n;
    else if (r.status === "bounced" || r.status === "complained") b.bounced += n;
    else if (r.status === "failed" || r.status === "unknown") b.failed += n;
    else b.handed += n;
    b.total += n;
  }
  const data = [...byBucket.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
  const sum = (k) => data.reduce((a, p) => a + p[k], 0);
  const totals = { delivered: sum("delivered"), handed: sum("handed"), bounced: sum("bounced"), failed: sum("failed"), total: sum("total") };

  const fmtBucket = (b) => (b === "Other" ? "Other" : granularity === "hour" ? `${b.slice(5, 10)} ${b.slice(11, 13)}:00` : b.slice(0, 10));

  // Map campaign timestamps onto matching buckets for markers on the time axis.
  const campaignByBucket = new Map();
  for (const c of campaigns || []) {
    const ts = c.queued_at || c.sent_at || c.created_at;
    if (!ts) continue;
    const key = granularity === "hour" ? `${String(ts).slice(0, 13)}:00:00Z` : String(ts).slice(0, 10);
    if (!byBucket.has(key)) continue;
    const list = campaignByBucket.get(key) || [];
    list.push(c.subject || c.id);
    campaignByBucket.set(key, list);
  }

  if (legendEl) {
    // Native replaceChildren() turns null into the text "null", so drop absent items first.
    legendEl.replaceChildren(...[
      // The colon sits inside <b> so .legend-item's flex gap does not open a space before it ("Handed 3:").
      el("span", { class: "legend-item" }, "Handed ", el("b", {}, `${fmt(totals.total)}:`)),
      el("span", { class: "legend-item" }, el("span", { class: "legend-swatch is-vol-delivered", "aria-hidden": "true" }), "Delivered ", el("b", {}, fmt(totals.delivered))),
      el("span", { class: "legend-item" }, el("span", { class: "legend-swatch", "aria-hidden": "true" }), "No result yet ", el("b", {}, fmt(totals.handed))),
      el("span", { class: "legend-item" }, el("span", { class: "legend-swatch is-fail", "aria-hidden": "true" }), "Bounced/compl. ", el("b", {}, fmt(totals.bounced))),
      el("span", { class: "legend-item" }, el("span", { class: "legend-swatch is-vol-failed", "aria-hidden": "true" }), "Failed/unk. ", el("b", {}, fmt(totals.failed))),
      campaignByBucket.size ? el("span", { class: "legend-item" }, el("span", { class: "legend-swatch is-today", "aria-hidden": "true" }), "Campaign") : null,
    ].filter(Boolean));
  }
  const defaultReadout = () => {
    if (!readoutEl) return;
    readoutEl.replaceChildren(`${fmt(totals.total)} handed across ${data.length} ${granularity === "hour" ? "hours" : "days"} · `, el("span", {}, "point at a bar for its breakdown"));
  };
  defaultReadout();

  if (!data.length) {
    container.replaceChildren(el("p", { class: "prose-note" }, "No messages in this period for the current filters."));
    return;
  }

  let lastWidth = 0;
  const draw = () => {
    const width = Math.max(260, Math.round(container.clientWidth || 680));
    if (Math.abs(width - lastWidth) < 2) return;
    lastWidth = width;
    const narrow = width < 520;
    const height = narrow ? 176 : 216;
    const padL = 2, padR = 36, padT = 16, padB = 28;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const baseY = padT + plotH;
    const max = niceMax(Math.max(1, ...data.map((p) => p.total)));
    const slot = plotW / data.length;
    const barW = Math.max(2, Math.min(14, slot * 0.56));
    const xAt = (i) => padL + slot * (i + 0.5);
    const hOf = (v) => (v / max) * plotH;

    const root = svg("svg", {
      class: "chart-svg",
      width,
      height,
      viewBox: `0 0 ${width} ${height}`,
      role: "group",
      "aria-label": `Email volume over ${data.length} ${granularity === "hour" ? "hours" : "days"}: ${totals.total} handed; ${totals.delivered} delivered, ${totals.handed} no result yet, ${totals.bounced} bounced or complained, ${totals.failed} failed or unknown`,
    });

    for (const lvl of [max / 2, max]) {
      const y = Math.round(baseY - hOf(lvl)) + 0.5;
      root.appendChild(svg("line", { class: "cx-grid", x1: padL, x2: padL + plotW, y1: y, y2: y }));
      root.appendChild(svg("text", { class: "cx-axis", x: width, y: y + 3.5, "text-anchor": "end" })).textContent = fmt(lvl);
    }
    root.appendChild(svg("line", { class: "cx-base", x1: padL, x2: padL + plotW, y1: baseY + 0.5, y2: baseY + 0.5 }));
    root.appendChild(svg("text", { class: "cx-axis", x: width, y: baseY + 3.5, "text-anchor": "end" })).textContent = "0";

    const groups = [];
    data.forEach((p, i) => {
      const x = xAt(i) - barW / 2;
      const g = svg("g", { class: "cx-vol-col" });
      let cursorY = baseY;
      const segs = [
        ["delivered", "cx-vol-delivered"],
        ["handed", "cx-vol-handed"],
        ["failed", "cx-vol-failed"],
        ["bounced", "cx-vol-bounced"],
      ];
      for (const [k, cls] of segs) {
        if (!p[k]) continue;
        const sh = Math.max(1.5, hOf(p[k]));
        cursorY -= sh;
        g.appendChild(svg("rect", { class: cls, x: x.toFixed(1), y: Math.max(padT, cursorY).toFixed(1), width: barW.toFixed(1), height: sh.toFixed(1), rx: Math.min(2, barW / 2).toFixed(1) }));
      }
      if (campaignByBucket.has(p.bucket)) {
        g.appendChild(svg("circle", { class: "cx-campaign-mark", cx: xAt(i).toFixed(1), cy: (baseY + 5).toFixed(1), r: 3 }));
      }
      root.appendChild(g);
      groups.push(g);
    });

    const labelIdx = narrow ? [0, data.length - 1] : [0, Math.floor((data.length - 1) / 2), data.length - 1];
    const seenIdx = new Set();
    labelIdx.forEach((i, k) => {
      if (seenIdx.has(i)) return;
      seenIdx.add(i);
      const anchor = k === 0 ? "start" : k === labelIdx.length - 1 ? "end" : "middle";
      const x = k === 0 ? padL : k === labelIdx.length - 1 ? padL + plotW : xAt(i);
      root.appendChild(svg("text", { class: "cx-axis", x, y: height - 6, "text-anchor": anchor })).textContent = fmtBucket(data[i].bucket);
    });

    data.forEach((p, i) => {
      const camps = campaignByBucket.get(p.bucket);
      const label = `${fmtBucket(p.bucket)}${granularity === "hour" ? " UTC" : ""}: ${p.total} handed: ${p.delivered} delivered, ${p.handed} no result yet, ${p.bounced} bounced/complained, ${p.failed} failed/unknown${camps ? `, campaign: ${camps.join(", ")}` : ""}`;
      const hit = svg("rect", {
        class: "cx-hit",
        x: padL + slot * i,
        y: padT - 4,
        width: Math.max(slot, 1),
        height: plotH + 12,
        tabindex: i === data.length - 1 ? "0" : "-1",
        role: "img",
        "aria-label": label,
      });
      const on = () => {
        groups.forEach((g, j) => g.classList.toggle("is-hover", j === i));
        if (readoutEl) {
          readoutEl.replaceChildren(...[
            el("b", {}, `${fmtBucket(p.bucket)}${granularity === "hour" ? " UTC" : ""}`),
            ` · ${fmt(p.total)} handed: ${fmt(p.delivered)} delivered · ${fmt(p.handed)} no result yet · ${fmt(p.bounced)} bounced/compl. · ${fmt(p.failed)} failed/unk.`,
            camps ? el("span", { class: "is-signal-text" }, ` · campaign: ${camps.join(", ")}`) : null,
          ].filter(Boolean));
        }
      };
      const off = () => { groups[i].classList.remove("is-hover"); defaultReadout(); };
      hit.addEventListener("pointerenter", on);
      hit.addEventListener("pointerleave", off);
      hit.addEventListener("focus", on);
      hit.addEventListener("blur", off);
      hit.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const hits = root.querySelectorAll(".cx-hit");
        const next = hits[Math.max(0, Math.min(hits.length - 1, i + (e.key === "ArrowLeft" ? -1 : 1)))];
        hits.forEach((h) => h.setAttribute("tabindex", "-1"));
        next.setAttribute("tabindex", "0");
        next.focus();
      });
      root.appendChild(hit);
    });

    container.replaceChildren(root);
  };

  draw();
  if ("ResizeObserver" in window) {
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (!container.isConnected) { ro.disconnect(); return; }
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(draw);
    });
    ro.observe(container);
  }
}
