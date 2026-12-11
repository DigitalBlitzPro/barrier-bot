// Click-only jobs the bot can't do through an API, for Grok (Kenny's computer agent) to do from its daily task page
// (/grok/<GROK_TASKS_SECRET>). Each task carries full instructions. Kenny never has to do these.

const { alert } = require('./alert');

async function addTask(db, { clientId = null, kind, title, instructions, data = {}, dedupeKey }) {
  const r = await db.query(
    `insert into barrier.grok_tasks (client_id, kind, title, instructions, data, dedupe_key) values ($1, $2, $3, $4, $5, $6)
     on conflict (dedupe_key) do nothing returning id`,
    [clientId, kind, title, instructions, JSON.stringify(data), dedupeKey]);
  return r.rows[0] ? r.rows[0].id : null;
}

const GBP_CONNECT = (c) => `1. In Gmail (contact@digitalblitzpro.com), find the Google invite to manage "${c.company}" and click Accept.
   If there's no invite yet, mark "Can't do" with "no GBP invite yet". That alerts #barrier-onboarding; the client's access reminder texts (C4b) keep going.
2. In GoHighLevel, switch to the sub-account "${c.company}".
3. Go to Marketing > Social Planner > Settings (or "Add account" / "Connect"). Choose Google Business Profile.
4. Sign in as contact@digitalblitzpro.com, allow access, then pick the location "${c.company}"${c.registered_city ? ` in ${c.registered_city}` : ''}. Save.
5. Click Done here. The bot starts scheduling this client's Google posts within a minute.`;

function websiteTask(c) {
  const p = String(c.website_platform || '').toLowerCase();
  c = { ...c, web_person: c.web_person || (c.raw_fields || {})['Barrier - Web Person'] || null };
  const site = c.website || 'their website';
  if (p.includes('wordpress')) return {
    kind: 'website_wordpress', title: `${c.company}: set up WordPress publishing`,
    instructions: `1. In Gmail (contact@digitalblitzpro.com), open the WordPress invite for ${site} and accept it. Set a password and save it in Kenny's password manager. Don't put it here.
2. In WordPress: Users > Profile > Application Passwords. Name: "Barrier Bot". Click Add New.
3. Copy the application password it shows (4 groups of letters). Paste it in the boxes below with the WordPress username, then click "Save login". That marks this task Done.
If the site has no "Application Passwords" section (a security plugin can hide it), mark "Can't do" and say so.`,
    data: { form: 'wordpress' },
  };
  if (/don.?t know|web person|other|^$/.test(p) && c.web_person) return {
    kind: 'website_web_person', title: `${c.company}: ask their web person for access`,
    instructions: `The client's web person: ${c.web_person}.
From contact@digitalblitzpro.com, send:
Subject: Website access for ${c.company}
"Hi, I'm Kenny with Digital Blitz. ${c.company} hired us for local SEO and asked us to add a few local service pages to ${site}. Could you invite contact@digitalblitzpro.com as an admin (or editor) on the site? If it's WordPress, an Administrator user works best. Thanks! Kenny / Digital Blitz"
Click Done once it's sent. When the invite arrives, the bot gives you a new task.`,
    data: {},
  };
  return {
    kind: 'website_accept', title: `${c.company}: accept the website invite (${c.website_platform || 'unknown platform'})`,
    instructions: `1. In Gmail (contact@digitalblitzpro.com), open the invite for ${site} (${c.website_platform || 'check which builder it is'}) and accept it. Save the login in Kenny's password manager.
2. Check you can open the site's page editor.
3. Click Done. Each month the bot will give you the new pages to publish there, with the text ready.
No invite after 3 days: mark "Can't do" with "no website invite yet".`,
    data: {},
  };
}

function publishTask(c, pages, previewBase) {
  const p = c.website_platform || 'their website builder';
  return {
    kind: 'publish_pages', title: `${c.company}: publish ${pages.length} new page${pages.length > 1 ? 's' : ''} on ${c.website || 'their site'}`,
    instructions: `Signed in as contact@digitalblitzpro.com on ${p}, for each page below:
1. Open the preview link. Copy the page title, the address (slug), the Google description and the page text.
2. Add a new page (articles go on the blog if the site has one). Paste the heading and body, keeping headings and bullet lists.
   Set the page address to the slug, and set the SEO title and description in the page's SEO settings.
3. Publish. Make sure the page is not hidden from search engines. Add it to the menu only if the site has a "Services" or "Service Areas" menu.
4. Copy the live page address into the box next to that page.
Then click Done.

${pages.map((w) => `• ${w.title}: ${previewBase}/work/${w.token}`).join('\n')}`,
    data: { workIds: pages.map((w) => w.id) },
  };
}

async function markTask(db, id, { status, note, notify = alert }) {
  const t = (await db.query(`update barrier.grok_tasks set status = $2, note = $3, done_at = now() where id = $1 and status = 'open' returning *`, [id, status, note || null])).rows[0];
  if (!t) return null;
  if (t.client_id) {
    // Anything waiting on setup gets another try now.
    await db.query(`update barrier.jobs set run_after = now() where client_id = $1 and status = 'pending' and error like 'NEEDS SETUP%'`, [t.client_id]);
  }
  if (status === 'cant') await notify('onboarding', `Grok couldn't do "${t.title}": ${note || 'no reason given'}`);
  return t;
}

// Month-1 setup promised on the sales page that has no API: listings, Bing and Apple profiles, the ChatGPT profile,
// and the website fixes from the baseline audit. Each becomes a Grok task when the client goes live.
function month1Tasks(c, fixes = []) {
  const who = `${c.company}${c.registered_city ? ` (${c.registered_city})` : ''}`;
  const nap = `Name: ${c.company}\nPhone: ${c.phone || '(on the contact)'}\nWebsite: ${c.website || '(none)'}\nAddress: as on their Google Business Profile`;
  const list = [
    { kind: 'm1_listings', title: `${c.company}: turn on directory listings`, instructions: `1. In ${who}'s GHL sub-account, open Reputation > Listings. If Listings isn't turned on for this sub-account, turn it on (Kenny decided Dec 5: every client gets GHL Listings).\n2. Submit the business with exactly these details, matching the Google profile:\n${nap}\n3. If GHL asks for payment details or a plan change to turn it on, don't enter anything: mark "Can't do: Listings needs billing" and Kenny will handle it.` },
    { kind: 'm1_bing', title: `${c.company}: Bing Places profile`, instructions: `As contact@digitalblitzpro.com, go to bingplaces.com > Import from Google Business Profile, pick ${who}, and submit. Use the same details as Google:\n${nap}\nIf Bing asks for a verification code sent to the business, mark "Can't do" with "needs client code"; the bot will tell Kenny.` },
    { kind: 'm1_apple', title: `${c.company}: Apple Business Connect`, instructions: `Go to businessconnect.apple.com, sign in with Digital Blitz's Apple ID, add ${who} with the same details as Google:\n${nap}\nApple verifies by phone call or document. If it needs the owner, mark "Can't do" with "needs client verification".` },
    { kind: 'm1_chatgpt', title: `${c.company}: ChatGPT business profile`, instructions: `The client was asked during access to claim their ChatGPT business profile and add contact@digitalblitzpro.com as a teammate. In Gmail, accept that invite, then check the profile shows the same details as Google:\n${nap}\nNo invite yet: mark "Can't do: no ChatGPT invite yet".` },
    { kind: 'm1_techs', title: `${c.company}: add their techs`, instructions: `Techs text the client's GHL number to send job photos and to start review requests ("R 616-555-0101 Jane"). The bot only listens to contacts tagged barrier-tech.
1. Get the list of techs (first and last name, cell number) from the kickoff call notes, or email the client (copy Kenny) for it.
2. In ${who}'s GHL sub-account, add each tech as a contact with their cell number and the tag barrier-tech.
3. Send the client this to forward to their techs: "After each job, text this number R, the customer's number and first name, like: R 616-555-0101 Jane. You'll get credit on the review leaderboard when they leave a review. You can also text job photos here."
4. Click Done.` },
  ];
  if (fixes.length) list.push({ kind: 'm1_site_fixes', title: `${c.company}: website fixes from the first audit`, instructions: `Signed in to ${c.website || 'their site'} as contact@digitalblitzpro.com, fix these from the baseline audit:\n${fixes.map((f) => `- ${f}`).join('\n')}\nSkip anything that needs the client (like a missing phone number you can't confirm) and say so in a "Can't do" note.` });
  return list;
}

module.exports = { month1Tasks, addTask, markTask, GBP_CONNECT, websiteTask, publishTask };
