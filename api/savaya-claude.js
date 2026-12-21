// Vercel function: the only place the Claude API key is used.
// Checks the caller is a signed-in Savaya member, then forwards one request to Claude.
export const config = { maxDuration: 120 };

const MAX_CHARS = 600000;

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || token === 'undefined') return res.status(401).json({ error: 'Sign in first' });

  const { SUPABASE_URL, SUPABASE_ANON_KEY, ANTHROPIC_API_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: 'Server is missing its Supabase or Claude settings' });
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
  const { messages, tools = [], tier = 'default', webSearch = false } = body;
  if (!Array.isArray(messages) || !messages.length || messages.length > 80) {
    return res.status(400).json({ error: 'Bad request' });
  }
  if (JSON.stringify(messages).length > MAX_CHARS) return res.status(413).json({ error: 'That is too much text for one request' });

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
    return res.status(200).json({ content: j.content, stop_reason: j.stop_reason });
  } catch (e) {
    return res.status(502).json({ error: 'Could not reach Claude' });
  }
}
