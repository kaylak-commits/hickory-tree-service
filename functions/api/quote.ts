/**
 * Cloudflare Pages Function — POST /api/quote.
 * Env vars (set by scripts/cf.py pages-env): RESEND_API_KEY, LEAD_FROM, LEAD_TO, LEAD_BCC, LEAD_BRAND.
 * KV binding LEADS (namespace <project>-leads): every lead is written BEFORE the send and
 * updated after, so a rejected send never loses the lead.
 * Sends FROM the one shared sender domain with Reply-To set to the customer. See RESEND SETUP.md.
 * The form always redirects to /thank-you/ whatever happens: a customer never sees an error page.
 *
 * SPAM FILTER (2026-12-08, Kayla). Every submission is still saved to KV. classify() sorts it:
 *   junk  -> emailed to LEAD_BCC only (the quiet inbox), subject "JUNK"
 *   maybe -> LEAD_TO + LEAD_BCC, subject "MAYBE lead"   (odd phone, no pitch)
 *   lead  -> LEAD_TO + LEAD_BCC, subject "New lead"
 * LEAD_TO is the alert inbox (or the renter). Junk never goes there.
 */
interface Env {
  RESEND_API_KEY?: string; LEAD_FROM?: string; LEAD_TO?: string; LEAD_BCC?: string; LEAD_BRAND?: string;
  LEADS?: { put(key: string, value: string): Promise<void> };
}
const redirect = (url: string) => new Response(null, { status: 303, headers: { Location: url } });

// Wording that sells something to us. A customer describing a job does not use these.
const PITCH: RegExp[] = [
  /\bSEO\b/i, /search engine/i, /(google|search) rank/i, /\brankings?\b/i, /(first|1st|top) page (of|on) google/i,
  /(web ?site|web) (design|redesign|develop|traffic|visibility)/i, /build(ing)? websites/i, /back ?links?\b/i, /guest post/i,
  /(digital|online|content|email) marketing/i, /lead[- ]gen(eration)?/i, /(more|get|getting|sell(ing)?) (qualified |exclusive )?leads/i,
  /google (business profile|my business|maps listing)/i, /(promotional|explainer|marketing) video/i, /our videos/i,
  /family office/i, /private equity/i, /business (loan|funding)/i, /line of credit/i, /(backing|investing in|acquir(e|ing)) .{0,30}(contractors|companies|businesses)/i,
  /unsubscribe/i, /your (business|company)'?s? (online|growth|visibility)/i, /\bskool\.com\b/i,
  /built (a |you a )?(new )?website for your/i,
  /partners? with .{0,30}(contractors|companies|businesses)/i, /(grow|growth) going into 20\d\d/i, /without taking any equity/i, /not a pitch/i,
  /(who'?s|who is) the right person/i, /\bsynergy\b/i, /private group/i, /(youtuber|\d+k subscribers|featured in my (next )?video)/i,
  /(AI|automat\w+) .{0,40}(automate|automation) (your|their) business/i, /built your (new )?website/i, /not a homeowner/i, /website companies/i, /your visitors/i,
  /(cost estimat(ion|ing)|quantity take[- ]?offs?)/i, /license .{0,40}business data/i,
];
const PITCH_EMAIL = /(seo|marketing|\.mkt|mkt\d*@|websolution|webstudio|websitepreview|leadsend|leads?\.co$|freshlaunched)/i;
// Cold-outreach senders: first.last@team.<name>.co (also m./mail./go. subdomains on .co)
const OUTREACH_EMAIL = /@(team|m|mail|go|get|hello|connect)\.[a-z0-9-]+\.co$/i;
// Numbers that have come back with different names on different sites
const SPAM_PHONES = new Set(['7163855541','7162140133','7163208457','6076006692','5189090749','9495080277','1201201200','3072076448','8889105515']);
const THROWAWAY = /@(sigismail|mailchuwee)\.com$/i;               // bot sign-up domains seen on the forms
const LINK = /(https?:\/\/|www\.|\b[a-z0-9-]{3,}\.(com|net|org|co|io|app|agency|biz|info)\b)/i;

const goodPhone = (p: string) => {
  let d = p.replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(d) && !/^(\d)\1+$/.test(d) && !/^\d{3}55501\d\d$/.test(d);
};

export function classify(l: { name: string; email: string; phone: string; project: string }): { verdict: 'lead' | 'maybe' | 'junk'; why: string } {
  const body = l.project.replace(/\S+@\S+\.\w+/g, ' ');          // a customer may repeat their own email address
  if (LINK.test(l.name)) return { verdict: 'junk', why: 'link in the name' };
  if (OUTREACH_EMAIL.test(l.email)) return { verdict: 'junk', why: 'cold-outreach email address' };
  if (SPAM_PHONES.has(l.phone.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''))) return { verdict: 'junk', why: 'phone number used by earlier junk' };
  if (THROWAWAY.test(l.email)) return { verdict: 'junk', why: 'throwaway email domain' };
  const hit = PITCH.find((re) => re.test(body));
  if (hit) return { verdict: 'junk', why: `sales wording: ${body.match(hit)![0]}` };
  if (LINK.test(body)) return { verdict: 'junk', why: 'web link in the message' };
  if (PITCH_EMAIL.test(l.email)) return { verdict: 'junk', why: 'marketing-style email address' };
  if (!goodPhone(l.phone)) return { verdict: 'maybe', why: 'phone number is not a valid US number' };
  if (/^[\d\s()+.-]+$/.test(l.project)) return { verdict: 'maybe', why: 'message is only a number' };
  return { verdict: 'lead', why: '' };
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const form = await request.formData();
  if (form.get('company')) return redirect('/thank-you/');            // honeypot
  const field = (k: string, max = 300) => String(form.get(k) ?? '').trim().slice(0, max);
  const name = field('name'), email = field('email'), phone = field('phone');
  const project = field('project', 5000), source = field('source'), service = field('service');
  if (!name || !email || !phone) return redirect('/contact/?error=missing');

  const host = new URL(request.url).hostname;
  const brand = env.LEAD_BRAND || host;
  const at = new Date().toISOString();
  const key = `lead:${at}:${crypto.randomUUID().slice(0, 8)}`;
  // emailcheck.py test sends stay out of the alert inbox.
  const { verdict, why } = source === 'emailcheck' ? { verdict: 'junk' as const, why: 'automated test' } : classify({ name, email, phone, project });
  const lead = { at, name, email, phone, service, project, source, host, verdict, why, status: 'pending', error: '' };
  const persist = async () => { if (env.LEADS) { try { await env.LEADS.put(key, JSON.stringify(lead)); } catch (e) { console.error('KV write failed', e); } } };
  await persist();
  if (!env.LEADS) console.error('NO LEADS KV BINDING', key);

  const text = [`Name:    ${name}`, `Email:   ${email}`, `Phone:   ${phone}`, `Service: ${service || '(not chosen)'}`, `Page:    ${source}`, `Site:    ${host}`, `Ref:     ${key}`, ...(why ? [`Filter:  ${why}`] : []), ``, `Project:`, project || '(nothing entered)'].join('\n');
  const to = verdict !== 'junk' ? env.LEAD_TO : env.LEAD_BCC || (source === 'emailcheck' ? env.LEAD_TO : undefined);
  const bcc = verdict === 'junk' ? undefined : env.LEAD_BCC;
  const label = verdict === 'junk' ? 'JUNK' : verdict === 'maybe' ? 'MAYBE lead' : 'New lead';
  if (verdict === 'junk' && !to) { lead.status = 'held'; }
  else if (env.RESEND_API_KEY && to && env.LEAD_FROM) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: env.LEAD_FROM.includes('<') ? env.LEAD_FROM : `${brand} <${env.LEAD_FROM}>`,
          to: [to],
          ...(bcc && { bcc: [bcc] }),
          reply_to: email,
          subject: `${label} - ${brand} - ${name.slice(0, 80)}`,
          text,
        }),
      });
      if (res.ok) lead.status = 'sent';
      else { lead.status = 'failed'; lead.error = `resend ${res.status}: ${(await res.text()).slice(0, 500)}`; console.error(lead.error, key); }
    } catch (err) { lead.status = 'failed'; lead.error = `fetch: ${String(err).slice(0, 500)}`; console.error(lead.error, key); }
  } else { lead.status = 'failed'; lead.error = 'email not configured'; console.error('LEAD (email not configured)\n' + text); }
  await persist();
  return redirect('/thank-you/');
};
