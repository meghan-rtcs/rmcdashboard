// Display rules for funnel conversion and donut center totals.
// A down arrow means this stage's count is lower than the previous stage.
// It is omitted when the counts are equal, and a rate is withheld entirely
// when the stages are not a comparable conversion.

export function donutCenterTotal(data) {
  const values = data && typeof data === "object" ? Object.values(data) : [];
  return values.reduce((sum, value) => {
    const n = Number(value);
    return sum + (Number.isFinite(n) && n > 0 ? n : 0);
  }, 0);
}

export function funnelStageRate(current, previous, samePeriod) {
  const cur = Number(current);
  const prev = Number(previous);
  if (samePeriod !== true || !Number.isFinite(cur) || !Number.isFinite(prev) || prev <= 0 || cur < 0 || cur > prev) {
    return { text: "\u2014", arrow: null };
  }
  return {
    text: Math.round((cur / prev) * 100) + "%",
    arrow: cur < prev ? "down" : null,
  };
}

export function funnelStages(steps) {
  return steps.map((step, index) => {
    const value = Number(step.value) || 0;
    if (index === 0) return { ...step, value, rate: null, arrow: null };
    const prev = steps[index - 1];
    const samePeriod = step.period != null && step.period === prev.period;
    const rate = funnelStageRate(value, prev.value, samePeriod);
    return { ...step, value, rate: rate.text, arrow: rate.arrow };
  });
}

// Slices are a partition of `total`, so the donut center cannot exceed the
// labeled count and cannot invent a slice when the count is zero.
export function showingChartParts(total, completed, noShows) {
  const cap = Math.max(Number(total) || 0, 0);
  const done = Math.min(Math.max(Number(completed) || 0, 0), cap);
  const missed = Math.min(Math.max(Number(noShows) || 0, 0), Math.max(cap - done, 0));
  return { Completed: done, "No-shows": missed, Other: cap - done - missed };
}
