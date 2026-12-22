/*
 * Savaya backend adapter.
 * The portal app was first built inside Claude, where it used Claude's page
 * capabilities (db, user, sample, assets). This file provides the same calls,
 * backed by Supabase (login, database, files) and the /api/savaya-claude
 * function (Claude). The app code itself barely changes.
 */
(function () {
  const CFG = window.SAVAYA_CONFIG;
  const sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce' }
  });
  const never = new Promise(() => {});

  // Access log: best effort, never blocks the page. Admins read it on the Activity page.
  const logEvent = (event, detail) => sb.rpc('log_event', { p_event: event, p_detail: detail || {} }).then(() => {}, () => {});

  // Sign-in gate: no session → login page; signed in but not on the list → login page with a note.
  const ready = (async () => {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) { location.replace(CFG.loginPath); return never; }
    const { data: role, error } = await sb.rpc('member_role');
    if (error || !role) {
      await logEvent('sign_in_refused', { session: session.user.last_sign_in_at });
      await sb.auth.signOut(); location.replace(CFG.loginPath + '?denied=1'); return never;
    }
    logEvent('sign_in', { session: session.user.last_sign_in_at });
    try { if (!sessionStorage.getItem('sv-visit')) { sessionStorage.setItem('sv-visit', '1'); logEvent('visit', { page: location.hash.slice(1) || 'home' }); } } catch (e) {}
    return { session, role, uid: session.user.id };
  })();

  const err = (e, code) => ({ code: code || (e && e.code === '42501' ? 'invalid_argument' : 'unavailable'), message: (e && e.message) || String(e) });
  const check = ({ data, error }) => { if (error) throw err(error, 'invalid_argument'); return data; };

  /* ---------- db: the document API the app uses ---------- */
  // "deals"                → records where collection = deals
  // "deals/<id>"           → one record
  // "deals/<id>/log"       → logs of that record
  // "deals/<id>/log/<lid>" → one log entry
  const parse = (path) => {
    const s = path.split('/').filter(Boolean);
    if (s.length === 1) return { kind: 'records', collection: s[0] };
    if (s.length === 2) return { kind: 'record', collection: s[0], id: s[1] };
    if (s.length === 3) return { kind: 'logs', collection: s[0], parent: s[1] };
    if (s.length === 4) return { kind: 'log', collection: s[0], parent: s[1], id: s[3] };
    throw new TypeError('Unsupported path: ' + path);
  };
  const snapDoc = (row) => ({ id: row.id, exists: !!row, data: () => row && row.data, metadata: { fromCache: false, hasPendingWrites: false } });
  const subs = new Set();
  const refreshAll = (table) => subs.forEach((s) => s.table === table && s.refresh());

  function query(path, order, limit) {
    const p = parse(path);
    const table = p.kind === 'records' ? 'records' : 'logs';
    const run = async () => {
      let q = sb.from(table).select('id,data');
      q = q.eq('collection', p.collection);
      if (p.kind === 'logs') q = q.eq('parent_id', p.parent);
      if (order) q = q.order('data->' + order.field, { ascending: order.dir !== 'desc' });
      if (limit) q = q.limit(limit);
      const rows = check(await q);
      const docs = rows.map(snapDoc);
      return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: { fromCache: false, hasPendingWrites: false } };
    };
    const api = {
      path,
      where() { return api; },
      orderBy: (field, dir) => query(path, { field, dir }, limit),
      limit: (n) => query(path, order, n),
      get: run,
      onSnapshot(next, onError) {
        let dead = false, timer = null;
        const sub = {
          table,
          refresh() {
            clearTimeout(timer);
            timer = setTimeout(async () => {
              try { const s = await run(); if (!dead) next(s); } catch (e) { if (!dead) onError && onError(e); }
            }, 120);
          }
        };
        subs.add(sub);
        const filter = 'collection=eq.' + p.collection;
        const ch = sb.channel('rt-' + table + '-' + path + '-' + Math.random().toString(36).slice(2))
          .on('postgres_changes', { event: '*', schema: 'public', table, filter }, () => sub.refresh())
          .subscribe();
        sub.refresh();
        return () => { dead = true; subs.delete(sub); sb.removeChannel(ch); };
      },
      doc: (id) => doc(path + '/' + (id || cryptoId())),
      add: async (data) => {
        const ref = doc(path + '/' + cryptoId());
        await ref.set(data);
        return ref;
      }
    };
    return api;
  }

  const cryptoId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

  function doc(path) {
    const p = parse(path);
    const isLog = p.kind === 'log';
    const table = isLog ? 'logs' : 'records';
    const key = (q) => { q = q.eq('id', p.id); return isLog ? q : q.eq('collection', p.collection); };
    return {
      id: p.id, path,
      async get() {
        const row = check(await key(sb.from(table).select('id,data')).maybeSingle());
        return row ? snapDoc(row) : { id: p.id, exists: false, data: () => undefined, metadata: { fromCache: false, hasPendingWrites: false } };
      },
      async set(data) {
        const row = isLog
          ? { id: p.id, collection: p.collection, parent_id: p.parent, data }
          : { collection: p.collection, id: p.id, data, updated_at: new Date().toISOString() };
        check(await sb.from(table).upsert(row));
        refreshAll(table);
      },
      async update(patch) {
        if (isLog) {
          const cur = check(await key(sb.from('logs').select('data')).maybeSingle());
          if (!cur) throw err('not found', 'invalid_argument');
          check(await key(sb.from('logs').update({ data: { ...cur.data, ...patch } })));
        } else {
          check(await sb.rpc('merge_record', { p_collection: p.collection, p_id: p.id, p_patch: patch }));
        }
        refreshAll(table);
      },
      async delete() {
        check(await key(sb.from(table).delete()));
        refreshAll(table);
      },
      collection: (sub) => query(path + '/' + sub),
      onSnapshot(next, onError) {
        return query(p.collection).onSnapshot((s) => {
          const d = s.docs.find((x) => x.id === p.id);
          next(d || { id: p.id, exists: false, data: () => undefined, metadata: { fromCache: false } });
        }, onError);
      }
    };
  }

  // Latest activity across every record in one collection (for the dashboard feed).
  async function recentLogs(collection, limit = 15) {
    const rows = check(await sb.from('logs').select('id,parent_id,data').eq('collection', collection)
      .order('data->at', { ascending: false }).limit(limit));
    return rows.map((r) => ({ id: r.id, parent: r.parent_id, ...r.data }));
  }

  const db = { doc, collection: (path) => query(path), recentLogs };

  /* ---------- user ---------- */
  const user = {
    id: async () => (await ready).uid,
    async me() {
      const { session, role, uid } = await ready, u = session.user, md = u.user_metadata || {};
      return { id: uid, email: u.email, name: md.full_name || md.name || '', photo: md.avatar_url || md.picture || '', role };
    },
    isOwner: async () => (await ready).role === 'admin',
    canEdit: async () => (await ready).role === 'admin',
    can: async (what) => (what === 'data.write' ? (await ready).role !== 'viewer' : null),
    async profiles(ids) {
      const rows = check(await sb.from('profiles').select('id,name,avatar').in('id', ids));
      const out = {};
      rows.forEach((r) => (out[r.id] = { name: r.name || '', photo: r.avatar || '' }));
      return out;
    }
  };

  /* ---------- Claude, through /api/savaya-claude ---------- */
  async function callClaude(body) {
    const { data: { session } } = await sb.auth.getSession();
    const r = await fetch(CFG.claudeApi, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (session && session.access_token) },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw { code: r.status === 429 ? 'rate_limited' : r.status === 403 || r.status === 401 ? 'not_granted' : 'error', message: j.error || 'Claude request failed (' + r.status + ')' };
    return j;
  }
  const textOf = (content) => (content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const sourcesOf = (content) => {
    const out = [];
    (content || []).forEach((b) => {
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) b.content.forEach((r) => r.url && out.push({ url: r.url, title: r.title || r.url }));
    });
    return out;
  };

  async function sample(input, opts = {}) {
    const messages = typeof input === 'string' ? [{ role: 'user', content: input }] : input.map((m) => ({ role: m.role, content: m.content }));
    const tools = (opts.tools || []).map((t) => ({ name: t.name, description: t.description || '', input_schema: t.inputSchema || { type: 'object', properties: {} } }));
    let sources = [], skipped = [];
    for (let step = 0; step < 12; step++) {
      if (opts.signal && opts.signal.aborted) throw { code: 'aborted', message: 'Stopped' };
      const r = await callClaude({ messages, tools, tier: opts.modelTier || 'default', webSearch: !!opts.webSearch, files: opts.files || [] });
      if (Array.isArray(r.skipped) && r.skipped.length) skipped = r.skipped;
      sources = sources.concat(sourcesOf(r.content));
      if (r.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: r.content }); continue; }
      if (r.stop_reason === 'tool_use' && tools.length) {
        messages.push({ role: 'assistant', content: r.content });
        const results = [];
        for (const b of r.content.filter((x) => x.type === 'tool_use')) {
          const t = opts.tools.find((x) => x.name === b.name);
          let out, isError = false;
          try { out = t ? await t.execute(b.input || {}) : 'Unknown tool'; } catch (e) { out = String((e && e.message) || e); isError = true; }
          results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out === undefined ? null : out).slice(0, 60000), is_error: isError });
        }
        messages.push({ role: 'user', content: results });
        continue;
      }
      const text = textOf(r.content);
      if (opts.onText) opts.onText({ text, delta: text });
      return { text, truncated: r.stop_reason === 'max_tokens', sources, skipped };
    }
    throw { code: 'error', message: 'Claude took too many steps on this question.' };
  }
  sample.json = async (input, opts = {}) => {
    const r = await sample(input, opts);
    const t = r.text.replace(/```(?:json)?/g, '').trim();
    const start = t.search(/[\[{]/);
    const end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
    try { return JSON.parse(t.slice(start, end + 1)); } catch (e) { throw { code: 'error', message: 'Claude did not return readable JSON. Try again.' }; }
  };
  sample.limits = async () => ({ webSearch: true, images: false });

  /* ---------- files (private Supabase storage) ---------- */
  const assets = {
    async download(id) {
      const { data, error } = await sb.storage.from('documents').download(id);
      if (error || !data) throw { code: 'error', message: (error && error.message) || 'Could not download the file' };
      return data;
    },
    async upload(file) {
      const path = cryptoId() + '/' + file.name.replace(/[^\w.\- ]+/g, '_');
      check(await sb.storage.from('documents').upload(path, file, { contentType: file.type || 'application/octet-stream' }));
      return { id: path, url: '', sizeBytes: file.size, contentType: file.type };
    }
  };
  async function openFile(id) {
    const w = window.open('', '_blank');
    const { data, error } = await sb.storage.from('documents').createSignedUrl(id, 300);
    if (error || !data) { if (w) w.close(); alert('Could not open this file.'); return; }
    if (w) w.location.href = data.signedUrl; else location.href = data.signedUrl;
  }

  /* ---------- company library (passcode checked by the database) ---------- */
  const rpcErr = (e) => ({ code: 'error', message: (e && e.message) || String(e) });
  const library = {
    async unlocked() { const { data, error } = await sb.rpc('library_unlocked'); if (error) throw rpcErr(error); return !!data; },
    async unlock(code) {
      const { data, error } = await sb.rpc('unlock_library', { p_code: code });
      if (error) { if (/too many/i.test(error.message || '')) logEvent('library_blocked', {}); throw rpcErr(error); }
      return !!data;
    },
    async lock() { const { error } = await sb.rpc('lock_library'); if (error) throw rpcErr(error); },
    async setCode(oldCode, newCode) {
      const { data, error } = await sb.rpc('set_library_code', { p_old: oldCode, p_new: newCode });
      if (error) throw rpcErr(error); return !!data;
    },
    async list() {
      const { data, error } = await sb.from('library_docs').select('*').order('created_at', { ascending: false });
      if (error) throw rpcErr(error); return data || [];
    },
    async upload(file, meta) {
      const path = (meta.folder || 'General').replace(/[^\w\- ]+/g, '_') + '/' + cryptoId() + '/' + file.name.replace(/[^\w.\- ]+/g, '_');
      const up = await sb.storage.from('library').upload(path, file, { contentType: file.type || 'application/octet-stream' });
      if (up.error) throw rpcErr(up.error);
      const me = (await ready).session.user.email;
      const { error } = await sb.from('library_docs').insert({
        folder: meta.folder || 'General', title: meta.title || file.name, company: meta.company || null, notes: meta.notes || null,
        file_path: path, file_name: file.name, size_bytes: file.size, content_type: file.type || null, uploaded_by: me
      });
      if (error) { await sb.storage.from('library').remove([path]); throw rpcErr(error); }
      logEvent('library_upload', { title: meta.title || file.name, folder: meta.folder || 'General' });
    },
    async update(id, patch) { const { error } = await sb.from('library_docs').update(patch).eq('id', id); if (error) throw rpcErr(error); },
    async remove(doc) {
      const s = await sb.storage.from('library').remove([doc.file_path]); if (s.error) throw rpcErr(s.error);
      const { error } = await sb.from('library_docs').delete().eq('id', doc.id); if (error) throw rpcErr(error);
      logEvent('library_delete', { title: doc.title, folder: doc.folder });
    },
    async download(doc) {
      const { data, error } = await sb.storage.from('library').download(doc.file_path);
      if (error || !data) throw rpcErr(error || 'Could not download the file');
      logEvent('library_download', { title: doc.title, folder: doc.folder });
      return data;
    },
    async open(doc) {
      const w = window.open('', '_blank');
      const { data, error } = await sb.storage.from('library').createSignedUrl(doc.file_path, 120);
      if (error || !data) { if (w) w.close(); throw rpcErr(error || 'Could not open this file.'); }
      logEvent('library_open', { title: doc.title, folder: doc.folder });
      if (w) w.location.href = data.signedUrl; else location.href = data.signedUrl;
    }
  };

  /* ---------- access log (admins only; the database refuses everyone else) ---------- */
  const access = {
    async list(limit = 1000) {
      const { data, error } = await sb.from('access_log').select('id,at,email,event,detail,ip,device').order('at', { ascending: false }).limit(limit);
      if (error) throw rpcErr(error); return data || [];
    }
  };

  /* ---------- Google Calendar, through /api/savaya-calendar ---------- */
  const calendar = {
    async call(action, data) {
      const { data: { session } } = await sb.auth.getSession();
      const r = await fetch(CFG.calendarApi || '/api/savaya-calendar', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (session && session.access_token) },
        body: JSON.stringify({ ...(data || {}), action })
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw { code: j.code || (r.status === 404 ? 'no_google' : 'error'), status: r.status, message: j.error || (r.status === 404 ? 'The calendar function is not deployed yet.' : 'Calendar request failed (' + r.status + ')') };
      return j;
    }
  };

  const namespaces = { db, user, sample, assets, library, access, calendar };
  window.SavayaBackend = {
    use: async (name) => { await ready; return namespaces[name] || null; },
    openFile,
    signOut: async () => { await logEvent('sign_out', {}); await sb.auth.signOut(); location.replace(CFG.loginPath); },
    whoami: async () => { const r = await ready; return { email: r.session.user.email, role: r.role }; }
  };
})();
