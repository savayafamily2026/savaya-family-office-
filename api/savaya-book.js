// Vercel function: public booking page (savayacapital.com/book).
// Anyone may call it, so it only ever returns free time slots (never event details),
// and every booking is checked again and rate-limited before it reaches the calendar.
// Needs in Vercel: SUPABASE_URL, SUPABASE_ANON_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, BOOKING_KEY.
import crypto from 'node:crypto';

export const config = { maxDuration: 30 };

const STEP = 30;            // minutes between possible start times
const GAPI = 'https://www.googleapis.com';

const keyOf = (secret) => crypto.createHash('sha256').update('savaya-calendar:' + secret).digest();
function open(blob, secret) {
  const [iv, tag, enc] = String(blob).split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', keyOf(secret), iv); d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

// ----- time zones -----
const FMT = new Map();
function parts(tz, t) {
  let f = FMT.get(tz);
  if (!f) FMT.set(tz, f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour, mm: +p.minute, ss: +p.second, wd: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) + 1 };
}
const offset = (tz, t) => { const p = parts(tz, t); return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(t / 1000) * 1000; };
function zoned(tz, y, m, d, hh, mm) {          // local wall time in tz -> UTC ms
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - offset(tz, guess);
  const o2 = offset(tz, t); if (guess - o2 !== t) t = guess - o2;
  return t;
}
const hm = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
function inHours(cfg, tz, start, end) {         // whole meeting inside that person's own working hours
  const a = parts(tz, start), b = parts(tz, end - 1);
  if (a.y !== b.y || a.m !== b.m || a.d !== b.d || !cfg.hours.days.includes(a.wd)) return false;
  return a.hh * 60 + a.mm >= hm(cfg.hours.start) && b.hh * 60 + b.mm < hm(cfg.hours.end);
}
const overlaps = (busy, s, e) => busy.some(([a, b]) => a < e && b > s);

class Fail extends Error { constructor(status, message) { super(message); this.status = status; } }

export default async function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  try {
    if (req.method !== 'POST') throw new Fail(405, 'POST only');
    const clean = (v) => String(v || '').replace(/\s+/g, '').replace(/^["']|["']$/g, '');
    const SUPABASE_URL = clean(process.env.SUPABASE_URL), SUPABASE_ANON_KEY = clean(process.env.SUPABASE_ANON_KEY), BOOKING_KEY = clean(process.env.BOOKING_KEY);
    const GOOGLE_CLIENT_ID = clean(process.env.GOOGLE_CLIENT_ID), GOOGLE_CLIENT_SECRET = clean(process.env.GOOGLE_CLIENT_SECRET);
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !BOOKING_KEY) throw new Fail(503, 'Booking is not set up yet.');
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';

    const rpc = async (name, args) => {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
        method: 'POST', headers: { apikey: SUPABASE_ANON_KEY, authorization: `Bearer ${SUPABASE_ANON_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ p_key: BOOKING_KEY, ...args })
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Fail(503, 'Booking is not available right now.');
      return j;
    };
    const { config: cfg, links } = await rpc('booking_data', {});
    const durations = (cfg.durations || [30]).map(Number).filter((n) => n >= 15 && n <= 180);
    const team = (cfg.team || []).map((p) => ({ ...p, email: String(p.email).toLowerCase() }));
    const host = team.find((p) => p.email === String(cfg.host).toLowerCase());
    if (!host) throw new Fail(503, 'Booking is not set up yet.');

    // Google access for everyone who has connected their calendar in the portal
    const access = {};
    await Promise.all(links.map(async (l) => {
      try {
        const r = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, refresh_token: open(l.token, GOOGLE_CLIENT_SECRET), grant_type: 'refresh_token' })
        });
        const j = await r.json(); if (j.access_token) access[l.email] = j.access_token;
      } catch (e) { /* that person is simply left out */ }
    }));
    if (!access[host.email]) return res.json({ unavailable: true, host: host.name, slots: [] });

    const now = Date.now(), until = now + (Number(cfg.daysAhead) || 21) * 864e5 + 864e5;
    const busyOf = async (email) => {
      const q = new URLSearchParams({ timeMin: new Date(now).toISOString(), timeMax: new Date(until).toISOString(), singleEvents: 'true', maxResults: '2500', fields: 'items(start,end,status,transparency,attendees(self,responseStatus))' });
      const r = await fetch(`${GAPI}/calendar/v3/calendars/primary/events?${q}`, { headers: { authorization: 'Bearer ' + access[email] } });
      if (!r.ok) throw new Error('calendar ' + r.status);
      const j = await r.json();
      return (j.items || []).filter((e) => e.status !== 'cancelled' && e.transparency !== 'transparent' && !(e.attendees || []).some((a) => a.self && a.responseStatus === 'declined'))
        .map((e) => [Date.parse(e.start.dateTime || e.start.date + 'T00:00:00Z'), Date.parse(e.end.dateTime || e.end.date + 'T00:00:00Z')]);
    };
    const busy = {};
    await Promise.all(team.filter((p) => access[p.email]).map(async (p) => { try { busy[p.email] = await busyOf(p.email); } catch (e) { if (p === host) throw new Fail(503, 'Booking is not available right now.'); } }));

    const slotsFor = (dur) => {
      const out = [], lead = now + (Number(cfg.leadHours) || 12) * 3600e3, ms = dur * 60e3;
      const t0 = parts(host.tz, now);
      for (let i = 0; i <= (Number(cfg.daysAhead) || 21); i++) {
        const day = new Date(Date.UTC(t0.y, t0.m - 1, t0.d + i));
        const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate();
        for (let min = hm(cfg.hours.start); min + dur <= hm(cfg.hours.end); min += STEP) {
          const s = zoned(host.tz, y, m, d, Math.floor(min / 60), min % 60), e = s + ms;
          if (s < lead || !inHours(cfg, host.tz, s, e) || overlaps(busy[host.email], s, e)) continue;
          const also = team.filter((p) => p !== host && busy[p.email] && inHours(cfg, p.tz, s, e) && !overlaps(busy[p.email], s, e));
          out.push({ s: new Date(s).toISOString(), w: also.map((p) => p.name) , _also: also });
        }
      }
      return out;
    };

    if (body.action === 'slots') {
      const dur = durations.includes(+body.duration) ? +body.duration : durations[0];
      return res.json({ host: host.name, hostTz: host.tz, duration: dur, durations, slots: slotsFor(dur).map(({ s, w }) => ({ s, w })) });
    }

    if (body.action === 'book') {
      const name = String(body.name || '').trim().replace(/\s+/g, ' '), email = String(body.email || '').trim().toLowerCase();
      const company = String(body.company || '').trim().slice(0, 120), topic = String(body.topic || '').trim().slice(0, 1500);
      if (body.website || Number(body.elapsed) < 3000) throw new Fail(400, 'Please try again.');          // bots
      if (name.length < 2 || name.length > 100) throw new Fail(400, 'Please give your name.');
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email) || email.length > 200) throw new Fail(400, 'Please give a valid email address.');
      if (team.some((p) => p.email === email)) throw new Fail(400, 'Please use your own email address.');
      const dur = durations.includes(+body.duration) ? +body.duration : durations[0];
      const slot = slotsFor(dur).find((x) => x.s === new Date(body.start).toISOString());
      if (!slot) throw new Fail(409, 'That time was just taken. Please pick another.');
      const c = await rpc('booking_count', { p_ip: ip, p_record: false });
      if (c.ip >= (Number(cfg.perVisitorPerDay) || 2) || c.all >= (Number(cfg.perDay) || 12)) throw new Fail(429, 'We could not take another booking right now. Please email us instead.');

      const start = Date.parse(slot.s), end = start + dur * 60e3;
      const ev = {
        summary: `${cfg.title || 'Call with Savaya Capital'}: ${name}${company ? ' (' + company + ')' : ''}`,
        description: [topic && 'What they would like to discuss:\n' + topic, `Booked by ${name}${company ? ', ' + company : ''} <${email}> via savayacapital.com/book`].filter(Boolean).join('\n\n'),
        start: { dateTime: new Date(start).toISOString(), timeZone: host.tz }, end: { dateTime: new Date(end).toISOString(), timeZone: host.tz },
        attendees: [{ email, displayName: name }, ...slot._also.map((p) => ({ email: p.email }))],
        guestsCanModify: false, guestsCanInviteOthers: true,
        conferenceData: { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } }
      };
      const r = await fetch(`${GAPI}/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all`, {
        method: 'POST', headers: { authorization: 'Bearer ' + access[host.email], 'content-type': 'application/json' }, body: JSON.stringify(ev)
      });
      const e = await r.json().catch(() => ({}));
      if (!r.ok) throw new Fail(502, 'The booking could not be made. Please try again or email us.');
      await rpc('booking_count', { p_ip: ip, p_record: true }).catch(() => {});

      const hp = parts(host.tz, start), date = `${hp.y}-${String(hp.m).padStart(2, '0')}-${String(hp.d).padStart(2, '0')}`;
      await rpc('booking_save', {
        p_id: `mt-${date.replace(/-/g, '')}-b${crypto.randomBytes(3).toString('hex')}`,
        p_data: {
          title: `${cfg.title || 'Call with Savaya Capital'}: ${name}${company ? ' (' + company + ')' : ''}`, date, time: `${String(hp.hh).padStart(2, '0')}:${String(hp.mm).padStart(2, '0')}`,
          attendees: [host.name.split(' ')[0], ...slot._also.map((p) => p.name), name], eventId: e.id || '', eventLink: e.htmlLink || '', meet: e.hangoutLink || '',
          agenda: topic, client: { name, email, company }, source: 'Booking page', createdAt: Date.now(), updatedAt: Date.now()
        }
      }).catch(() => {});
      return res.json({ ok: true, start: slot.s, duration: dur, with: [host.name, ...slot.w], meet: e.hangoutLink || '' });
    }

    throw new Fail(400, 'Unknown action');
  } catch (e) {
    return res.status(e instanceof Fail ? e.status : 500).json({ error: e instanceof Fail ? e.message : 'Booking is not available right now.' });
  }
}
