// Verstuurt e-mails (facturen, offertes, herinneringen) via Resend.
// Beveiligd: alleen een ingelogde Biddly-gebruiker mag versturen, en alleen
// vanaf een afzenderadres dat in de instellingen van een van zijn eigen
// bedrijven staat. Supabase-RLS bepaalt welke instellingen hij kan zien.

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://nwpjvnjtqmrohyykrhdh.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_K03VAdwJo2Gt5N00ACogHA_Y0U85wv6';
const MAX_RECIPIENTS = 10;

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return json(405, { error: 'Method not allowed' });
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    return json(500, { error: 'RESEND_API_KEY is not configured in the Netlify environment variables.' });
  }

  // 1. Wie vraagt dit? Rechtstreeks bij Supabase nagaan.
  const headers = event.headers || {};
  const auth = headers.authorization || headers.Authorization || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return json(401, { error: 'Not signed in. Sign in again and retry.' });

  let user;
  try {
    const who = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token },
    });
    if (!who.ok) return json(401, { error: 'Session expired. Sign in again and retry.' });
    user = await who.json();
  } catch (e) {
    return json(502, { error: 'Could not verify your session. Try again.' });
  }
  if (!user || !user.id) return json(401, { error: 'Not signed in. Sign in again and retry.' });

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch (e) {
    return json(400, { error: 'Invalid JSON body.' });
  }

  const { to, subject, html, text, replyTo, fromName, fromEmail, attachments } = body;

  if (!to) return json(400, { error: 'No recipient address supplied.' });
  if (!subject) return json(400, { error: 'No subject supplied.' });

  const recipients = (Array.isArray(to) ? to : [to]).map(x => String(x || '').trim()).filter(Boolean);
  if (!recipients.length) return json(400, { error: 'No recipient address supplied.' });
  if (recipients.length > MAX_RECIPIENTS) return json(400, { error: `Too many recipients (max ${MAX_RECIPIENTS}).` });

  const sender = (fromEmail || process.env.DEFAULT_FROM_EMAIL || '').trim();
  if (!sender) {
    return json(400, { error: 'No sender address configured. Set it in Settings, or set DEFAULT_FROM_EMAIL.' });
  }

  // 2. Mag deze gebruiker vanaf dit adres versturen?
  let allowed;
  try {
    allowed = await allowedSenders(token);
  } catch (e) {
    return json(502, { error: 'Could not check your sender address. Try again.' });
  }
  if (process.env.DEFAULT_FROM_EMAIL) allowed.add(process.env.DEFAULT_FROM_EMAIL.trim().toLowerCase());
  if (!allowed.has(sender.toLowerCase())) {
    return json(403, { error: `The sender address ${sender} is not set in the settings of your company.` });
  }

  const payload = {
    from: fromName ? `${String(fromName).replace(/[<>"\r\n]/g, '')} <${sender}>` : sender,
    to: recipients,
    subject: String(subject).replace(/[\r\n]+/g, ' '),
  };
  if (html) payload.html = html;
  if (text) payload.text = text;
  if (replyTo) payload.reply_to = replyTo;

  if (Array.isArray(attachments) && attachments.length) {
    payload.attachments = attachments
      .filter(a => a && a.filename && a.content)
      .map(a => ({ filename: a.filename, content: a.content }));
  }

  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const raw = await resp.text();
    let data = {};
    try { data = JSON.parse(raw); } catch (e) {}

    if (!resp.ok) {
      const detail = (data && (data.message || data.error)) || raw.slice(0, 300) || 'Unknown error from Resend.';
      return json(resp.status, { error: `Resend: ${detail}` });
    }

    return json(200, { id: data.id || '', ok: true });
  } catch (err) {
    return json(502, { error: `Could not reach Resend: ${err.message}` });
  }
};

// Afzenderadressen uit de instellingen van de bedrijven die deze gebruiker
// mag zien (dezelfde regel als in de app: emailSenderEmail, anders email).
async function allowedSenders(token) {
  const url = `${SUPABASE_URL}/rest/v1/workspace_data?select=value&key=like.c_*_settings`;
  const r = await fetch(url, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token },
  });
  if (!r.ok) throw new Error('settings ' + r.status);
  const rows = await r.json();
  const set = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    let v = row && row.value;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { v = null; } }
    if (!v || typeof v !== 'object') continue;
    for (const k of ['emailSenderEmail', 'email']) {
      const a = String(v[k] || '').trim().toLowerCase();
      if (a) set.add(a);
    }
  }
  return set;
}

function json(statusCode, obj) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(obj),
  };
}
