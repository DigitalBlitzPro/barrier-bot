// The short, true lines the v4 nurture messages pull from a Territory Scan (decided Dec 5). Built from numbers only,
// never written by AI, so every line can be traced to the scan:
//   Barrier - Scan Summary   3 bullet lines for the first results text
//   Barrier - Scan Insight   the one sentence most worth knowing
//   Barrier - Top3 Spots, Barrier - AI Mentioned
//   Barrier - Rescan Summary what changed between two scans (week 9)

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Where the spots they're missing are, relative to the middle of the grid. Only said when one side clearly dominates.
function missingDirection(points, size = 7) {
  const mid = (size - 1) / 2;
  const missing = (points || []).filter((p) => !p.error && !(p.rank && p.rank <= 3));
  if (missing.length < 6) return null;
  const share = (f) => missing.filter(f).length / missing.length;
  const n = share((p) => p.row < mid), s = share((p) => p.row > mid), w = share((p) => p.col < mid), e = share((p) => p.col > mid);
  const ns = n - s >= 0.25 ? 'north' : s - n >= 0.25 ? 'south' : null;
  const ew = e - w >= 0.25 ? 'east' : w - e >= 0.25 ? 'west' : null;
  return ns && ew ? `${ns} and ${ew}` : ns || ew;
}

function scanSummary(scan) {
  const { grid, business, ai, city } = scan;
  const lines = [];
  if (!business.onMaps) lines.push(`- We couldn't find ${business.name} on Google Maps around ${city}`);
  else if (grid.top3 === 0) lines.push(`- Not in the top 3 on Google Maps in any of the ${grid.checked} spots we checked around ${city}`);
  else lines.push(`- Top 3 on Google Maps in ${grid.top3} of ${grid.checked} spots around ${city}`);
  const lead = grid.leaders[0];
  if (lead && lead.spots > grid.top3) lines.push(`- ${lead.name} is top 3 in ${plural(lead.spots, 'spot', 'spots')}`);
  else if (lead && business.onMaps && grid.top3 > 0) lines.push(`- No other company is top 3 in more spots than you`);
  if (ai.asked > 0) lines.push(`- AI assistants named you in ${ai.mentioned} of ${ai.asked} answers`);
  return lines.join('\n');
}

function scanInsight(scan) {
  const { grid, business, ai, city } = scan;
  const lead = grid.leaders[0];
  const yr = business.reviews, lr = lead && lead.reviews;
  if (business.onMaps && lead && lead.spots > grid.top3 && yr != null && lr != null) {
    if (lr < yr) return `${lead.name} has ${lr} Google reviews to your ${yr}, and still shows up top 3 in more of ${city} than you do, so reviews aren't what's holding you back.`;
    if (lr >= yr * 2 && lr - yr >= 50) return `${lead.name} has ${lr} Google reviews to your ${yr}, and they're top 3 in ${lead.spots} spots to your ${grid.top3}.`;
  }
  const where = missingDirection(scan.points);
  const from = business.onMaps ? 'your listing' : `the middle of ${city}`;
  if (business.onMaps && grid.notFound >= Math.ceil(grid.checked / 2)) {
    return `You didn't show up at all in ${grid.notFound} of the ${grid.checked} spots we checked${where ? `, mostly ${where} of ${from}` : ''}.`;
  }
  if (ai.asked > 0 && ai.mentioned === 0) return `None of the AI assistants named you when we asked them who to call for pest control in ${city}.`;
  if (where && business.onMaps) return `Most of the spots where you're not in the top 3 are ${where} of ${from}.`;
  return `You're top 3 in ${grid.top3} of ${grid.checked} spots around ${city}, so the rest is still up for grabs.`;
}

// Two scans of the same business, oldest first. Only lines with a real number on both sides.
function rescanSummary(before, after) {
  const lines = [];
  const b = before.grid, a = after.grid;
  if (b.top3 === a.top3) lines.push(`- Still top 3 in ${a.top3} of ${a.checked} spots`);
  else lines.push(`- Top 3 in ${a.top3} of ${a.checked} spots, ${a.top3 > b.top3 ? 'up' : 'down'} from ${b.top3}`);
  const lead = a.leaders[0];
  if (lead) {
    const was = (b.leaders || []).find((l) => l.name === lead.name);
    lines.push(was ? `- ${lead.name}: ${was.spots} spots then, ${lead.spots} now` : `- ${lead.name} now holds the most spots (${lead.spots})`);
  }
  if (before.ai.asked > 0 && after.ai.asked > 0) lines.push(`- AI answers naming you: ${before.ai.mentioned} of ${before.ai.asked} then, ${after.ai.mentioned} of ${after.ai.asked} now`);
  return lines.join('\n');
}

// The business's Google ID from a Maps link, when the link has one (cid=…, or the hex pair in a place URL).
function cidFromUrl(url) {
  const s = String(url || '');
  const m = s.match(/[?&]cid=(\d+)/);
  if (m) return m[1];
  const h = s.match(/0x[0-9a-f]+:0x([0-9a-f]+)/i);
  if (h) { try { return BigInt(`0x${h[1]}`).toString(); } catch { return null; } }
  return null;
}

module.exports = { scanSummary, scanInsight, rescanSummary, missingDirection, cidFromUrl };
