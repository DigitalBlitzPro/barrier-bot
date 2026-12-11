// The public example dashboard (/dash/example): the real client dashboard (dashPage.js) filled with made-up numbers
// for a made-up company, so the website can show what a monthly report looks like. No client data. DECISIONS.md, Monthly report.
const { renderDash } = require('./dashPage');

const [START, NOW] = [[null, 20, 19, 19, 19, 20, null, 20, 18, 17, 7, 17, 18, 20, 19, 7, 6, 6, 6, 17, 19, 19, 7, 6, 1, 2, 7, 19, 19, 17, 6, 6, 6, 17, 19, 20, 18, 17, 7, 17, 18, 20, null, 20, 19, 19, 19, 20, null], [null, 20, 19, 9, 9, 20, null, 20, 8, 7, 3, 7, 8, 20, 9, 7, 2, 2, 2, 7, 19, 9, 3, 2, 1, 2, 3, 9, 19, 7, 2, 2, 2, 7, 19, 20, 8, 7, 3, 7, 8, 20, null, 20, 9, 9, 19, 20, null]];
const points = (ranks) => ranks.map((rank, i) => ({ row: Math.floor(i / 7), col: i % 7, rank }));
const pct = (ranks) => Math.round((100 * ranks.filter((r) => r && r <= 3).length) / ranks.length);
const daysAgo = (n, now) => new Date(now.getTime() - n * 86400000).toISOString();

function exampleView(now = new Date()) {
  const post = (title, d) => ({ kind: 'gbp_post', status: 'published', title, published_at: daysAgo(d, now) });
  const page = (title, d) => ({ kind: 'local_page', status: 'published', title, published_at: daysAgo(d, now) });
  return {
    client: { company: 'Riverbend Pest Control', registered_city: 'Springfield' },
    baseline: { grid_pct: pct(START), ai_hits: 0, ai_asked: 12, reviews: 61, rating: 4.6, created_at: daysAgo(182, now), data: { points: points(START) } },
    latest: { grid_pct: pct(NOW), ai_hits: 3, ai_asked: 12, reviews: 118, rating: 4.8, created_at: daysAgo(2, now), data: { points: points(NOW) } },
    work: [
      post('Termite signs most homeowners miss', 3),
      page('Termite control in Westfield', 6),
      post('Spiders indoors: when to call a pro', 10),
      page('Mosquito control in Springfield', 13),
      post('Mice moving indoors? Seal these 5 spots', 17),
      page('Termite control in Oak Ridge', 20),
      post('Meet our techs: Marcus and Dana', 24),
      { kind: 'article', status: 'ready', title: 'How much does termite treatment cost in Springfield?', created_at: daysAgo(1, now) },
    ],
    leaders: [{ tech: 'Marcus T.', month: 5, total: 31 }, { tech: 'Dana R.', month: 3, total: 22 }, { tech: 'Luis M.', month: 1, total: 14 }],
  };
}

const BANNER = '<div style="background:#0d2a36;border:1px solid #00D4FF;color:#E2EAF2;border-radius:10px;padding:12px 14px;margin:0 0 22px;font-size:14.5px">'
  + '<b style="color:#00D4FF">Example report.</b> Riverbend Pest Control is a made-up company and these are sample numbers, so you can see what Blitz Barrier clients get every month. '
  + '<a style="color:#00D4FF;font-weight:700" href="https://barrier.digitalblitzpro.com/territory-scan">Get your own free Territory Scan</a></div>';

function renderExampleDash(now = new Date()) {
  return renderDash(exampleView(now))
    .replace('This page is private to Riverbend Pest Control.', 'This is an example with made-up numbers.')
    .replace('<h1>', BANNER + '<h1>');
}

module.exports = { exampleView, renderExampleDash };
