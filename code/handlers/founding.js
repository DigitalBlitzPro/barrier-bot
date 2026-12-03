// Founding clients (decided Dec 3): the first 5 paying clients (one per city, which the plan already guarantees) get
// their first month free with checkout code FOUNDING. In exchange, at 90 days they let us share their before-and-after
// and leave an honest review. The bot never moves money: it only marks the client, tells Slack and gives Grok tasks.

const { alert } = require('../shared/alert');
const { addTask } = require('../shared/grokTasks');
const { Ghl } = require('../shared/ghl');

const SPOTS = 5;
const CODE = 'FOUNDING';

// C1 (purchase): take a founding spot if one is left. One statement, so two purchases at once can't both take spot 5.
async function foundingCheck({ db, job, deps = {} }) {
  const r = await db.query(
    `update barrier.clients set founding = true
      where id = $1 and not founding and (select count(*) from barrier.clients where founding) < $2
      returning id, company, registered_city, ghl_contact_id,
        (select count(*) from barrier.clients where founding) + 1 as n`,
    [job.client_id, SPOTS]);
  const c = r.rows[0];
  if (!c) return { founding: false };
  const n = Number(c.n);
  const say = deps.alert || alert;
  const ghl = deps.ghl || (deps.skipGhl ? null : new Ghl());
  if (ghl) await ghl.addTags(c.ghl_contact_id, ['barrier-founding']);
  await say('clients', `Founding client ${n} of ${SPOTS}: ${c.company || 'unknown'} (${c.registered_city || 'no city'}). First month free; at 90 days they share their before-and-after and leave a review.`);
  await addTask(db, {
    clientId: c.id, kind: 'founding_invoice', dedupeKey: `founding_invoice:${c.id}`,
    title: `${c.company}: check the founding first month was free`,
    instructions: `1. In GoHighLevel (Digital Blitz account) go to Payments > Transactions and find ${c.company}'s first Barrier payment.
2. If it was $0 (code ${CODE} used), click Done.
3. If they were charged, don't refund anything. Mark "Can't do" with "charged $___, needs a founding credit". That alerts Kenny, who handles money.`,
  });
  if (n >= SPOTS) {
    await say('clients', `All ${SPOTS} founding spots are taken. Grok has a task to turn off code ${CODE} and take the founding paragraph out of the S1 Day 10 and Day 60 emails.`);
    await addTask(db, {
      kind: 'founding_full', dedupeKey: 'founding_full',
      title: 'Founding spots are full: turn off the offer',
      instructions: `1. GoHighLevel (Digital Blitz account) > Payments > Coupons: set coupon ${CODE} to inactive.
2. Automation > S1 | BARRIER | Nurture 90 Day: in the Day 10 and Day 60 emails, delete the paragraph that starts "I'm taking 5 founding companies". Save. Don't change anything else.
3. Click Done.`,
    });
  }
  return { founding: true, n };
}

// Day 90 after kickoff: ask for the review and permission to share the before-and-after. GHL (C15) sends the ask on
// the tag; the bot tells Slack so the numbers can be pulled from the month-3 report.
async function foundingAsk({ db, job, deps = {} }) {
  const c = (await db.query(
    `select id, company, ghl_contact_id, founding, status from barrier.clients where id = $1`, [job.client_id])).rows[0];
  if (!c || !c.founding || c.status !== 'active') return { skipped: 'not an active founding client' };
  const ghl = deps.ghl || (deps.skipGhl ? null : new Ghl());
  if (ghl) await ghl.addTags(c.ghl_contact_id, ['barrier-founding-90']);
  await (deps.alert || alert)('clients', `${c.company} reached 90 days as a founding client. C15 is asking for their review and permission to share the before-and-after.`);
  return { asked: true };
}

module.exports = { foundingCheck, foundingAsk, SPOTS, CODE };
