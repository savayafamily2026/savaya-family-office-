// Vercel function: Google Calendar for Savaya Intelligence.
// Each team member connects their own Google Calendar once. The long-lived Google token is
// encrypted here (key derived from GOOGLE_CLIENT_SECRET) before it is stored in Supabase,
// and only this function can turn it back into a usable token.
// Needs in Vercel: SUPABASE_URL, SUPABASE_ANON_KEY (already there), GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET.
import crypto from 'node:crypto';

export const config = { maxDuration: 60 };

const SCOPES = [
  'openid', 'email',
  'https://www.googleapis.com/auth/calendar.events',      // see and book meetings
  'https://www.googleapis.com/auth/documents.readonly'     // read Gemini meeting notes
];
const GAPI = 'https://www.googleapis.com';

const keyOf = (secret) => crypto.createHash('sha256').update('savaya-calendar:' + secret).digest();
function seal(text, secret) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', keyOf(secret), iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}
function open(blob, secret) {
  const [iv, tag, enc] = String(blob).split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', keyOf(secret), iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

class Fail extends Error { constructor(status, message, code) { super(message); this.status = status; this.code = code; } }

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') throw new Fail(405, 'POST only');
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token || token === 'undefined') throw new Fail(401, 'Sign in first');
    const clean = (v) => String(v || '').replace(/\s+/g, '').replace(/^["']|["']$/g, '');
    const SUPABASE_URL = clean(process.env.SUPABASE_URL), SUPABASE_ANON_KEY = clean(process.env.SUPABASE_ANON_KEY);
    const GOOGLE_CLIENT_ID = clean(process.env.GOOGLE_CLIENT_ID), GOOGLE_CLIENT_SECRET = clean(process.env.GOOGLE_CLIENT_SECRET);
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) throw new Fail(503, 'Server is missing its Supabase settings');
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) throw new Fail(503, 'Calendar is not set up yet: add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Vercel', 'no_google');

    // Supabase calls run as the caller, so the database rules decide what they may do.
    const rpc = async (name, args = {}) => {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
        method: 'POST', headers: { apikey: SUPABASE_ANON_KEY, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(args)
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Fail(r.status === 401 ? 401 : 500, (j && j.message) || 'Database error');
      return j;
    };
    const role = await rpc('member_role').catch(() => null);
    if (!role) throw new Fail(403, 'Not on the Savaya team list');

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const action = String(body.action || '');

    const google = async (path, opts = {}, access) => {
      const r = await fetch(path.startsWith('http') ? path : GAPI + path, {
        ...opts, headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json', ...(opts.headers || {}) }
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        const msg = (j.error && (j.error.message || j.error_description || j.error)) || `Google error ${r.status}`;
        throw new Fail(r.status === 404 ? 404 : r.status === 403 ? 403 : 502, String(msg), r.status === 403 ? 'google_denied' : undefined);
      }
      return j;
    };
    const accessToken = async () => {
      const link = (await rpc('get_calendar_link'))?.[0];
      if (!link || !link.token_enc) throw new Fail(409, 'Connect your Google Calendar first', 'not_connected');
      let refresh;
      try { refresh = open(link.token_enc, GOOGLE_CLIENT_SECRET); } catch (e) { throw new Fail(409, 'Reconnect your Google Calendar', 'not_connected'); }
      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, refresh_token: refresh, grant_type: 'refresh_token' })
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.access_token) {
        if (j.error === 'invalid_grant') await rpc('delete_calendar_link').catch(() => {});
        throw new Fail(409, 'Google asked to reconnect your calendar', 'not_connected');
      }
      return { access: j.access_token, refresh, email: link.email };
    };

    if (action === 'config') {
      const st = await rpc('calendar_status');
      return res.json({ clientId: GOOGLE_CLIENT_ID, scopes: SCOPES.join(' '), connected: !!(st && st.connected), email: st && st.email || '' });
    }

    if (action === 'exchange') {
      const { code, redirectUri } = body;
      if (!code || !/^https:\/\/[^/]+\/portal\/calendar-callback$/.test(String(redirectUri))) throw new Fail(400, 'Bad request');
      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri, grant_type: 'authorization_code' })
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Fail(400, j.error_description || j.error || 'Google did not accept the sign-in');
      if (!j.refresh_token) throw new Fail(400, 'Google did not send a long-lived token. Remove Savaya Intelligence from myaccount.google.com/permissions and connect again.');
      const granted = String(j.scope || '');
      if (!granted.includes('calendar.events')) throw new Fail(400, 'Calendar access was not ticked on the Google screen. Connect again and allow calendar access.');
      const me = await google('/oauth2/v3/userinfo', {}, j.access_token).catch(() => ({}));
      await rpc('save_calendar_link', { p_token: seal(j.refresh_token, GOOGLE_CLIENT_SECRET), p_email: me.email || '', p_scopes: granted });
      return res.json({ connected: true, email: me.email || '', docs: granted.includes('documents.readonly') });
    }

    if (action === 'disconnect') {
      try { const t = await accessToken(); await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t.refresh), { method: 'POST' }); } catch (e) {}
      await rpc('delete_calendar_link');
      return res.json({ connected: false });
    }

    if (action === 'events') {
      const { access } = await accessToken();
      const from = new Date(body.from || Date.now() - 7 * 864e5), to = new Date(body.to || Date.now() + 21 * 864e5);
      if (isNaN(from) || isNaN(to) || to - from > 120 * 864e5) throw new Fail(400, 'Bad date range');
      const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250' });
      const j = await google('/calendar/v3/calendars/primary/events?' + q, {}, access);
      const events = (j.items || []).filter((e) => e.status !== 'cancelled').map((e) => ({
        id: e.id, title: e.summary || '(no title)', start: e.start?.dateTime || e.start?.date, end: e.end?.dateTime || e.end?.date,
        allDay: !e.start?.dateTime, link: e.htmlLink, location: e.location || '',
        meet: e.hangoutLink || (e.conferenceData?.entryPoints || []).find((p) => p.entryPointType === 'video')?.uri || '',
        description: String(e.description || '').slice(0, 3000), organizer: e.organizer?.email || '',
        attendees: (e.attendees || []).filter((a) => !a.resource).slice(0, 40).map((a) => ({ email: a.email, name: a.displayName || '', self: !!a.self, response: a.responseStatus })),
        notes: (e.attachments || []).filter((a) => /document/.test(a.mimeType || '')).map((a) => ({ title: a.title, url: a.fileUrl, fileId: a.fileId }))
      }));
      return res.json({ events, timeZone: j.timeZone || '' });
    }

    if (action === 'create') {
      const { access } = await accessToken();
      const title = String(body.title || '').trim().slice(0, 300);
      const start = new Date(body.start), end = new Date(body.end);
      if (!title || isNaN(start) || isNaN(end) || end <= start) throw new Fail(400, 'Give the meeting a title, a start and an end');
      const attendees = (Array.isArray(body.attendees) ? body.attendees : []).map((a) => String(a).trim()).filter((a) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a)).slice(0, 50);
      const ev = {
        summary: title, description: String(body.description || '').slice(0, 8000), location: String(body.location || '').slice(0, 300),
        start: { dateTime: start.toISOString(), timeZone: body.timeZone || undefined }, end: { dateTime: end.toISOString(), timeZone: body.timeZone || undefined },
        attendees: attendees.map((email) => ({ email }))
      };
      if (body.meet) ev.conferenceData = { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } };
      const q = new URLSearchParams({ conferenceDataVersion: '1', sendUpdates: body.notify === false ? 'none' : 'all' });
      const e = await google('/calendar/v3/calendars/primary/events?' + q, { method: 'POST', body: JSON.stringify(ev) }, access);
      return res.json({ id: e.id, link: e.htmlLink, meet: e.hangoutLink || '', start: e.start?.dateTime, end: e.end?.dateTime });
    }

    if (action === 'doc') {
      const { access } = await accessToken();
      const m = String(body.url || body.fileId || '').match(/(?:\/d\/|^)([a-zA-Z0-9_-]{20,})/);
      if (!m) throw new Fail(400, 'That is not a Google Docs link');
      const d = await google(`https://docs.googleapis.com/v1/documents/${m[1]}?includeTabsContent=true`, {}, access);
      const text = (els) => (els || []).map((el) => {
        if (el.paragraph) return (el.paragraph.elements || []).map((x) => x.textRun?.content || '').join('');
        if (el.table) return (el.table.tableRows || []).map((r) => (r.tableCells || []).map((c) => text(c.content).trim()).join(' | ')).join('\n') + '\n';
        return '';
      }).join('');
      const tabs = [];
      const walk = (list) => (list || []).forEach((t) => { tabs.push({ title: t.tabProperties?.title || '', text: text(t.documentTab?.body?.content) }); walk(t.childTabs); });
      if (d.tabs) walk(d.tabs); else tabs.push({ title: '', text: text(d.body?.content) });
      const all = tabs.map((t) => (tabs.length > 1 && t.title ? `## ${t.title}\n` : '') + t.text).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
      return res.json({ title: d.title || '', text: all.slice(0, 250000), truncated: all.length > 250000 });
    }

    throw new Fail(400, 'Unknown action');
  } catch (e) {
    const status = e instanceof Fail ? e.status : 500;
    return res.status(status).json({ error: e instanceof Fail ? e.message : 'Calendar request failed', code: e.code });
  }
}
