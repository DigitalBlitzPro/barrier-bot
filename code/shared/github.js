// Publishes pages to client sites we build and host from GitHub (Netlify, Vercel or Cloudflare Pages deploy on push).
// The client's repo is "Barrier - Site Repo" (owner/name) in their record; Railway: GITHUB_TOKEN (contents: write on those repos).
// Each page is written as <slug>/index.html, a complete page in the site's own layout file if it has one (_barrier/layout.html,
// with {{title}}, {{description}}, {{h1}} and {{body}}), otherwise a plain page.

function siteRepo(c) {
  const r = String((c.raw_fields || {})['Barrier - Site Repo'] || c.site_repo || '').trim();
  return /^[\w.-]+\/[\w.-]+$/.test(r) ? r : null;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

async function gh(method, path, body, fetchImpl, token) {
  const res = await fetchImpl(`https://api.github.com${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'barrier-bot' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000),
  });
  const j = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, j };
}

async function publishToGitHub(repo, { kind, page, client }, fetchImpl = fetch, env = process.env) {
  if (!env.GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is not set in Railway');
  const layoutRes = await gh('GET', `/repos/${repo}/contents/_barrier/layout.html`, null, fetchImpl, env.GITHUB_TOKEN);
  const layout = layoutRes.ok ? Buffer.from(layoutRes.j.content, 'base64').toString('utf8')
    : `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{{title}}</title><meta name="description" content="{{description}}"></head><body><main><h1>{{h1}}</h1>{{body}}</main></body></html>`;
  const html = layout.replace(/{{title}}/g, esc(page.title)).replace(/{{description}}/g, esc(page.metaDescription)).replace(/{{h1}}/g, esc(page.h1 || page.title)).replace(/{{body}}/g, page.html);
  const dir = kind === 'article' ? `blog/${page.slug}` : page.slug;
  const path = `${dir}/index.html`;
  const existing = await gh('GET', `/repos/${repo}/contents/${path}`, null, fetchImpl, env.GITHUB_TOKEN);
  const put = await gh('PUT', `/repos/${repo}/contents/${path}`, {
    message: `Add ${kind === 'article' ? 'article' : 'local page'}: ${page.title}`, content: Buffer.from(html).toString('base64'),
    ...(existing.ok ? { sha: existing.j.sha } : {}),
  }, fetchImpl, env.GITHUB_TOKEN);
  if (!put.ok) throw new Error(`GitHub ${repo}: HTTP ${put.status} ${put.j.message || ''}`);
  const site = String(client.website || '').replace(/\/$/, '');
  return { id: put.j.content?.sha || null, url: site ? `${/^https?:/.test(site) ? site : `https://${site}`}/${dir}/` : null };
}

module.exports = { siteRepo, publishToGitHub };
