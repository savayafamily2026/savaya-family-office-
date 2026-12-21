// Vercel function: the only place the Claude API key is used.
// Checks the caller is a signed-in Savaya member, then forwards one request to Claude.
export const config = { maxDuration: 300 };

const MAX_CHARS = 600000;
const MAX_FILE_BYTES = 24 * 1024 * 1024;   // all attached files together
const BUCKETS = ['documents', 'library'];

// Download files the caller is allowed to see (storage access rules run as the caller)
// and turn them into Claude document blocks. PDFs and plain text only.
async function fileBlocks(files, token, SUPABASE_URL, SUPABASE_ANON_KEY) {
  const out = [], skipped = [];
  let total = 0;
  for (const f of (Array.isArray(files) ? files : []).slice(0, 10)) {
    const bucket = String(f && f.bucket || ''), path = String(f && f.path || ''), name = String(f && f.name || path.split('/').pop());
    if (!BUCKETS.includes(bucket) || !path || path.includes('..')) { skipped.push(name); continue; }
    const ext = name.toLowerCase().split('.').pop();
    const isPdf = ext === 'pdf', isText = ['txt', 'md', 'csv', 'tsv', 'json'].includes(ext);
    if (!isPdf && !isText) { skipped.push(name); continue; }
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/authenticated/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}`, {
      headers: { apikey: SUPABASE_ANON_KEY, authorization: `Bearer ${token}` }
    });
    if (!r.ok) { skipped.push(name); continue; }
    const buf = Buffer.from(await r.arrayBuffer());
    total += buf.length;
    if (total > MAX_FILE_BYTES) { skipped.push(name); continue; }
    out.push(isPdf
      ? { type: 'document', title: name.slice(0, 200), source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } }
      : { type: 'document', title: name.slice(0, 200), source: { type: 'text', media_type: 'text/plain', data: buf.toString('utf8') } });
  }
  if (out.length) out[out.length - 1].cache_control = { type: 'ephemeral' };   // re-reading the same deck in later steps costs less
  return { blocks: out, skipped };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || token === 'undefined') return res.status(401).json({ error: 'Sign in first' });

  const { SUPABASE_URL, SUPABASE_ANON_KEY, ANTHROPIC_API_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !ANTHROPIC_API_KEY) {
    return res.status(503).json({ error: ANTHROPIC_API_KEY ? 'Server is missing its Supabase settings' : 'Claude is not connected yet: add ANTHROPIC_API_KEY in Vercel', code: 'no_key' });
  }

  // Membership check runs as the caller, so it uses the same rules as the database.
  let role = null;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/member_role`, {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}'
    });
    if (r.ok) role = await r.json();
  } catch (e) { /* treated as not a member */ }
  if (!role) return res.status(403).json({ error: 'Not on the Savaya team list' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const { messages, tools = [], tier = 'default', webSearch = false, files = [] } = body;
  if (!Array.isArray(messages) || !messages.length || messages.length > 80) {
    return res.status(400).json({ error: 'Bad request' });
  }
  if (JSON.stringify(messages).length > MAX_CHARS) return res.status(413).json({ error: 'That is too much text for one request' });

  let skipped = [];
  if (Array.isArray(files) && files.length) {
    try {
      const fb = await fileBlocks(files, token, SUPABASE_URL, SUPABASE_ANON_KEY);
      skipped = fb.skipped;
      if (fb.blocks.length) {
        const first = messages[0];
        const content = typeof first.content === 'string' ? [{ type: 'text', text: first.content }] : first.content;
        messages[0] = { ...first, content: [...fb.blocks, ...content] };
      }
    } catch (e) { return res.status(502).json({ error: 'Could not read the attached files' }); }
  }

  const model =
    tier === 'complex' ? (process.env.CLAUDE_MODEL_COMPLEX || 'claude-opus-5-5') :
    tier === 'quick' ? (process.env.CLAUDE_MODEL_QUICK || 'claude-haiku-5-5') :
    (process.env.CLAUDE_MODEL || 'claude-sonnet-5-5');

  const allTools = (Array.isArray(tools) ? tools : []).slice(0, 12).map((t) => ({
    name: String(t.name).slice(0, 64),
    description: String(t.description || '').slice(0, 1000),
    input_schema: t.input_schema && typeof t.input_schema === 'object' ? t.input_schema : { type: 'object', properties: {} }
  }));
  if (webSearch) allTools.push({ type: process.env.CLAUDE_WEB_SEARCH_TOOL || 'web_search_20250305', name: 'web_search', max_uses: 5 });

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 8000, messages, ...(allTools.length ? { tools: allTools } : {}) })
    });
    const j = await r.json();
    if (!r.ok) return res.status(r.status === 429 ? 429 : 502).json({ error: (j && j.error && j.error.message) || 'Claude API error' });
    return res.status(200).json({ content: j.content, stop_reason: j.stop_reason, skipped });
  } catch (e) {
    return res.status(502).json({ error: 'Could not reach Claude' });
  }
}
