// Public settings for the Savaya portal. Both Supabase values are safe to publish:
// the database is protected by the access rules in supabase/schema.sql.
window.SAVAYA_CONFIG = {
  supabaseUrl: 'https://zvrbwhijksoraicnkutt.supabase.co',        // Supabase → Project Settings → API → Project URL
  supabaseAnonKey: 'sb_publishable_9qRyP2As_X4lQP2M9Hll_w_ssyXFacG',                // Supabase → Project Settings → API → anon public key
  googleDomain: 'savayafamily.com',                      // pre-selects Savaya accounts on Google's sign-in screen
  loginPath: '/login',
  portalPath: '/portal',
  claudeApi: '/api/savaya-claude'
};
