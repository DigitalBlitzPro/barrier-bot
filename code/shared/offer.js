// The live Barrier offer (decided Dec 5). The first 5 standard-plan clients are founding clients: 3 months free in
// exchange for an honest review (positive or not, never on Google or Yelp, and it says they got 3 months free).
// After those 5, the standard plan's first month is $199. The New Website plan is unchanged ($497 from month one).
//
// Every nurture message reads the offer from two GHL custom values, so the copy updates itself when a spot is taken:
//   Barrier Offer Line   "3 months free for the first 5 pest companies with code FOUNDING (3 of 5 spots left)" | "$199 for your first month"
//   Barrier Spots Left   "3" | "0"
//   Barrier Founding Note what founding clients give in return | a single space once spots run out
// The sales page reads the same state from GET /offer.

const SPOTS = 5;
const CODE = 'FOUNDING';
const FOUNDING_NOTE = 'Founding companies do one thing in return: a 20-minute recorded call with me at 90 days about how it went, good or bad.';

function offerFrom(taken) {
  const left = Math.max(0, SPOTS - Number(taken || 0));
  return {
    spots: SPOTS, taken: Number(taken || 0), left, founding: left > 0,
    note: left > 0 ? FOUNDING_NOTE : ' ',
    line: left > 0 ? `3 months free for the first ${SPOTS} pest companies with code ${CODE} (${left} of ${SPOTS} spots left)` : '$199 for your first month',
  };
}

async function offerState(db) {
  const r = await db.query('select count(*)::int as n from barrier.clients where founding');
  return offerFrom(r.rows[0] ? r.rows[0].n : 0);
}

// Push the offer into GHL's custom values. Never throws: a failure tells Slack and gives Grok the exact values to type.
async function syncOffer(db, { ghl, say, addTask, force = false } = {}) {
  const o = await offerState(db);
  const values = { 'Barrier Offer Line': o.line, 'Barrier Spots Left': String(o.left), 'Barrier Founding Note': o.note };
  try {
    const changed = await ghl.setCustomValues(values, { force });
    return { ...o, synced: true, changed };
  } catch (e) {
    if (say) await say('clients', `Couldn't update the offer in GHL (${e.message.slice(0, 120)}). Grok has a task to set it by hand.`);
    if (addTask) await addTask(db, {
      kind: 'offer_values', dedupeKey: `offer_values:${o.left}`,
      title: `Set the Barrier offer to "${o.line}"`,
      instructions: `In GoHighLevel (Digital Blitz account) > Settings > Custom Values, set:
- Barrier Offer Line = ${o.line}
- Barrier Spots Left = ${o.left}
- Barrier Founding Note = ${o.left > 0 ? o.note : '(a single space)'}
Type them exactly as shown, save, and click Done.`,
    });
    return { ...o, synced: false, error: e.message };
  }
}

module.exports = { SPOTS, CODE, offerFrom, offerState, syncOffer };
