// Grok's daily task page: /grok/<GROK_TASKS_SECRET>. Lists open tasks with instructions and Done / Can't do buttons.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

function renderTasks(tasks, base) {
  const body = tasks.length ? tasks.map((t) => {
    const extra = t.data && t.data.form === 'wordpress'
      ? `<label>WordPress username <input name="wp_user" required></label><label>Application password <input name="wp_app_password" required autocomplete="off"></label>
         <label>Login address (optional) <input name="wp_url" placeholder="https://site.com/wp-admin"></label>`
      : t.kind === 'publish_pages' ? (t.data.workIds || []).map((id) => `<label>Live address for page ${id} <input name="url_${id}" placeholder="https://..."></label>`).join('') : '';
    return `<section><h2>${esc(t.title)}</h2><pre>${esc(t.instructions)}</pre>
<form method="post" action="${base}/task/${t.id}/done">${extra}<button>${t.data && t.data.form === 'wordpress' ? 'Save login (Done)' : 'Done'}</button></form>
<form method="post" action="${base}/task/${t.id}/cant" class="cant"><input name="note" placeholder="Why not?" required><button>Can't do</button></form></section>`;
  }).join('') : '<p>No open tasks.</p>';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Barrier tasks</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:820px;margin:24px auto;padding:0 16px;color:#111}
section{border:1px solid #ccc;border-radius:8px;padding:14px;margin:16px 0}h2{font-size:18px;margin:0 0 8px}pre{white-space:pre-wrap;font:15px/1.5 system-ui,sans-serif;background:#f6f6f6;padding:10px;border-radius:6px}
label{display:block;margin:6px 0}input{width:100%;padding:6px;font:inherit}button{margin-top:8px;padding:8px 14px;font:inherit;cursor:pointer}.cant{margin-top:10px}</style></head>
<body><h1>Barrier tasks (${tasks.length} open)</h1>${body}</body></html>`;
}

module.exports = { renderTasks };
