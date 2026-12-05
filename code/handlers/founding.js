// Founding clients (decided Dec 3, changed Dec 5): the first 5 standard-plan clients get 3 months free. In exchange,
// at 90 days they do a recorded review call with Kenny (honest, positive or not; they keep the free months either way).
// Anything published from it says they got 3 months free, and it never goes on Google or Yelp. New Website plan clients
// are never founding. The bot never moves money: it marks the client, updates the live offer, tells Slack and gives
// Grok tasks.

const { alert } = require('../shared/alert');
const { addTask } = require('../shared/grokTasks');
const { Ghl } = require('../shared/ghl');
const { SPOTS, syncOffer } = require('../shared/offer');

// C1 (purchase): take a founding spot if one is left. One statement, so two purchases at once can't both take spot 5
// unless the count really allows it.
async function foundingCheck({ db, job, deps = {} }) {
  const r = await db.query(
    `update barrier.clients set founding = true
      where id = $1 and not founding and coalesce(plan, 'standard') = 'standard'
        and (select count(*) from barrier.clients where founding) < $2
      returning id, company, registered_city, ghl_contact_id,
        (select count(*) from barrier.clients where founding) + 1 as n`,
    [job.client_id, SPOTS]);
  const c = r.rows[0];
  if (!c) return { founding: false };
  const n = Number(c.n);
  const say = deps.alert || alert;
  const ghl = deps.ghl || (deps.skipGhl ? null : new Ghl());
  if (ghl) await ghl.addTags(c.ghl_contact_id, ['barrier-founding']);
  await say('clients', `Founding client ${n} of ${SPOTS}: ${c.company || 'unknown'} (${c.registered_city || 'no city'}). First 3 months free; at 90 days they do a recorded review call with you.`);
  await addTask(db, {
    clientId: c.id, kind: 'founding_invoice', dedupeKey: `founding_invoice:${c.id}`,
    title: `${c.company}: check the founding months are free`,
    instructions: `1. In GoHighLevel (Digital Blitz account) go to Payments > Subscriptions and open ${c.company}'s Barrier subscription.
2. If the first 3 months are $0 and month 4 bills at the normal price, click Done.
3. If they were charged, don't refund anything. Mark "Can't do" with "charged $___, needs a founding credit". That alerts Kenny, who handles money.`,
  });
  const offer = ghl ? await syncOffer(db, { ghl, say, addTask }) : null;
  if (n >= SPOTS) {
    await say('clients', `All ${SPOTS} founding spots are taken. The offer in every message now reads "$199 for your first month". Grok has a task to switch the checkout.`);
    await addTask(db, {
      kind: 'founding_full', dedupeKey: 'founding_full',
      title: 'Founding spots are full: switch the checkout to $199',
      instructions: `1. GoHighLevel (Digital Blitz account) > Payments > Coupons: set coupon FOUNDING to inactive.
2. On the sales page, the "Start" buttons must go to the $199 first-month checkout, not the founding one. If they don't, fix the link and save.
3. Click Done.`,
    });
  }
  return { founding: true, n, offer: offer && offer.line };
}

// Day 90 after kickoff: invite the founding client to a recorded 90-day review call with Kenny (decided Dec 5). GHL (C15)
// texts and emails the booking link on the tag. The bot gives Kenny their before-and-after so the call is specific.
function beforeAfter(first, last) {
  if (!first || !last || first.id === last.id) return 'No monthly numbers yet to compare.';
  const line = (label, a, b, unit = '') => (a == null || b == null) ? null : `${label}: ${a}${unit} then ${b}${unit}`;
  return [
    line('Top 3 on the map', first.grid_pct, last.grid_pct, '% of spots'),
    line('Average map rank', first.avg_rank, last.avg_rank),
    line('AI answers naming them', first.ai_hits != null ? `${first.ai_hits}/${first.ai_asked}` : null, last.ai_hits != null ? `${last.ai_hits}/${last.ai_asked}` : null),
    line('Google reviews', first.reviews, last.reviews),
  ].filter(Boolean).join('\n');
}

async function foundingAsk({ db, job, deps = {} }) {
  const c = (await db.query(
    `select id, company, ghl_contact_id, founding, status from barrier.clients where id = $1`, [job.client_id])).rows[0];
  if (!c || !c.founding || c.status !== 'active') return { skipped: 'not an active founding client' };
  const snaps = (await db.query(
    `select id, grid_pct, avg_rank, ai_hits, ai_asked, reviews from barrier.snapshots where client_id = $1 order by created_at`, [c.id])).rows;
  const numbers = beforeAfter(snaps[0], snaps[snaps.length - 1]);
  const ghl = deps.ghl || (deps.skipGhl ? null : new Ghl());
  if (ghl) await ghl.addTags(c.ghl_contact_id, ['barrier-founding-90']);
  await (deps.alert || alert)('clients', `${c.company} reached 90 days as a founding client. C15 sent them the link to book their recorded 90-day review call with you.
Their numbers since kickoff:
${numbers}
Ask them to say what changed in their own words. When you publish the recording or quotes, say they got their first 3 months free.`);
  return { asked: true, numbers };
}

module.exports = { foundingCheck, foundingAsk, beforeAfter, SPOTS };
