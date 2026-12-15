// hubspot: two jobs for the SBP Mail Toolkit.
//  sync: called every hour by the database (and by "Sync now"). Pulls owners, companies and contacts from HubSpot.
//  push / push_company: called by the toolkit when a rep adds or edits a contact or company. Sends it to HubSpot.
//  Never sends blanks and never deletes anything in HubSpot.
// Needs the secret HUBSPOT_TOKEN (HubSpot service key). Turn OFF "Verify JWT" for this function.

const BASE = Deno.env.get("SUPABASE_URL") || "https://nglfnbzfpvapoeuqayrz.supabase.co";
const PUBLISHABLE = "sb_publishable_FD8MNOxsYDUhZKLXzE182A_GIJ0b_3x"; // public key, same one the web page uses
const HS = "https://api.hubapi.com";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function token() {
  const t = Deno.env.get("HUBSPOT_TOKEN");
  if (!t) throw new Error("HUBSPOT_TOKEN secret is not set in Supabase");
  return t;
}
async function hs(path: string, init: RequestInit = {}, tries = 4): Promise<any> {
  for (let i = 0; ; i++) {
    const res = await fetch(HS + path, {
      ...init,
      headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json", ...(init.headers || {}) },
    });
    if (res.status === 429 && i < tries) { await sleep(1500 * (i + 1)); continue; } // HubSpot rate limit, wait and retry
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 401) throw new Error("HubSpot key was rejected. It may have rotated. Paste the new key into Supabase secrets as HUBSPOT_TOKEN.");
      throw new Error(`HubSpot ${res.status} on ${path.split("?")[0]}: ${text.slice(0, 200)}`);
    }
    return text ? JSON.parse(text) : {};
  }
}
async function rpc(fn: string, args: unknown) {
  const res = await fetch(`${BASE}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE, Authorization: `Bearer ${PUBLISHABLE}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Database said: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/* ───────── sync ───────── */
async function sync(secret: string) {
  // 1. owners
  const owners: { id: string; email: string }[] = [];
  let after = "";
  do {
    const r = await hs(`/crm/v3/owners?limit=500${after ? "&after=" + after : ""}`);
    for (const o of r.results || []) if (o.email) owners.push({ id: String(o.id), email: String(o.email).toLowerCase() });
    after = r.paging?.next?.after || "";
  } while (after);
  const mapped: string[] = await rpc("hs_mapped", { p_secret: secret, p_owners: owners });
  if (!mapped.length) throw new Error("No HubSpot owner matches a toolkit login yet.");

  // 2. Fabricator companies owned by toolkit reps (HubSpot type PARTNER = "Fabricator"). Other types never come in.
  const companies: any[] = [];
  for (let i = 0; i < mapped.length; i += 100) {
    let next = "";
    do {
      const r = await hs(`/crm/v3/objects/companies/search`, {
        method: "POST",
        body: JSON.stringify({
          filterGroups: [{ filters: [
            { propertyName: "hubspot_owner_id", operator: "IN", values: mapped.slice(i, i + 100) },
            { propertyName: "type", operator: "EQ", value: "PARTNER" },
          ] }],
          properties: ["name", "domain", "hubspot_owner_id", "address", "city", "state", "zip", "type", "num_associated_deals"],
          limit: 100, ...(next ? { after: next } : {}),
        }),
      });
      for (const c of r.results || []) {
        const p = c.properties || {};
        companies.push({ id: String(c.id), name: p.name, domain: p.domain, owner_id: p.hubspot_owner_id, address: p.address, city: p.city, state: p.state, zip: p.zip, type: p.type, deals: p.num_associated_deals });
      }
      next = r.paging?.next?.after || "";
      await sleep(250); // search allows about 5 calls a second
    } while (next);
  }

  // 3. which contacts belong to those companies
  const contactCompany = new Map<string, string>();
  for (let i = 0; i < companies.length; i += 100) {
    const r = await hs(`/crm/v4/associations/companies/contacts/batch/read`, {
      method: "POST", body: JSON.stringify({ inputs: companies.slice(i, i + 100).map((c) => ({ id: c.id })) }),
    });
    for (const row of r.results || []) {
      for (const t of row.to || []) {
        const kid = String(t.toObjectId);
        if (!contactCompany.has(kid)) contactCompany.set(kid, String(row.from.id));
      }
    }
  }

  // 4. contact details
  const ids = [...contactCompany.keys()];
  const contacts: any[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const r = await hs(`/crm/v3/objects/contacts/batch/read`, {
      method: "POST",
      body: JSON.stringify({
        properties: ["firstname", "lastname", "email", "phone", "mobilephone", "jobtitle", "city", "lastmodifieddate", "notes_last_contacted", "hs_email_optout", "hs_email_hard_bounce_reason_enum"],
        inputs: ids.slice(i, i + 100).map((id) => ({ id })),
      }),
    });
    for (const k of r.results || []) {
      const p = k.properties || {};
      contacts.push({
        id: String(k.id), company_id: contactCompany.get(String(k.id)),
        firstname: p.firstname, lastname: p.lastname, email: p.email, phone: p.phone, mobilephone: p.mobilephone,
        jobtitle: p.jobtitle, city: p.city, updated: p.lastmodifieddate || k.updatedAt, last_contacted: p.notes_last_contacted,
        optout: p.hs_email_optout, bounce: p.hs_email_hard_bounce_reason_enum,
      });
    }
  }

  // 5. contacts owned by toolkit reps that have no company. They are not emailed; reps just see a list to fix in HubSpot.
  const loose: any[] = [];
  for (let i = 0; i < mapped.length; i += 100) {
    let next = "";
    do {
      const r = await hs(`/crm/v3/objects/contacts/search`, {
        method: "POST",
        body: JSON.stringify({
          filterGroups: [{ filters: [
            { propertyName: "hubspot_owner_id", operator: "IN", values: mapped.slice(i, i + 100) },
            { propertyName: "associatedcompanyid", operator: "NOT_HAS_PROPERTY" },
          ] }],
          properties: ["firstname", "lastname", "email", "hubspot_owner_id"],
          limit: 100, ...(next ? { after: next } : {}),
        }),
      });
      for (const k of r.results || []) {
        const p = k.properties || {};
        if (!contactCompany.has(String(k.id))) loose.push({ id: String(k.id), owner_id: p.hubspot_owner_id, firstname: p.firstname, lastname: p.lastname, email: p.email });
      }
      next = r.paging?.next?.after || "";
      await sleep(250);
    } while (next);
  }

  // 6. hand it all to the database in one go
  return await rpc("hs_apply", { p_secret: secret, p: { owners, companies, contacts, loose } });
}

/* ───────── push rep changes to HubSpot (never blanks, never deletes) ───────── */
async function asRep(jwt: string, path: string, init: RequestInit = {}) {
  const res = await fetch(`${BASE}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: PUBLISHABLE, Authorization: `Bearer ${jwt}`, "Content-Type": "application/json", Prefer: "return=representation", ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Database said: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
function props(pairs: [string, unknown][]) {
  const out: Record<string, string> = {};
  for (const [k, v] of pairs) if (v !== null && v !== undefined && String(v).trim() !== "") out[k] = String(v).trim();
  return out;
}
async function repOwnerId(jwt: string): Promise<string | null> {
  // the rep's HubSpot owner: their login email, or an Admin "HubSpot owners" row (like salessupport for Abhi)
  const emails: string[] = (await asRep(jwt, "rpc/my_hubspot_owner_emails", { method: "POST", body: "{}" })) || [];
  for (const e of emails) {
    const r = await hs(`/crm/v3/owners?email=${encodeURIComponent(e)}&limit=1`);
    if (r.results?.[0]?.id) return String(r.results[0].id);
  }
  return null;
}
function existingId(err: Error) { const m = /Existing ID:\s*(\d+)/i.exec(err.message); return m ? m[1] : null; }

async function pushCompany(jwt: string, companyId: string) {
  const rows = await asRep(jwt, `companies?id=eq.${encodeURIComponent(companyId)}&select=*`);
  const c = rows?.[0];
  if (!c) return reply(404, { error: "Company not found" });
  const p = props([["name", c.name], ["domain", c.domain], ["city", c.city], ["state", c.state]]);
  if (c.hubspot_id) {
    await hs(`/crm/v3/objects/companies/${encodeURIComponent(c.hubspot_id)}`, { method: "PATCH", body: JSON.stringify({ properties: p }) });
    return reply(200, { pushed: "updated" });
  }
  const owner = await repOwnerId(jwt);
  if (!owner) return reply(400, { error: "Your login is not matched to a HubSpot owner. Ask GG to add you under Admin, HubSpot owners." });
  const made = await hs(`/crm/v3/objects/companies`, { method: "POST", body: JSON.stringify({ properties: { ...p, hubspot_owner_id: owner, type: "PARTNER" } }) });
  await asRep(jwt, `companies?id=eq.${encodeURIComponent(companyId)}`, { method: "PATCH", body: JSON.stringify({ hubspot_id: String(made.id), in_hubspot: true }) });
  return reply(200, { pushed: "created", hubspot_id: String(made.id) });
}

async function pushContact(jwt: string, contactId: string) {
  const rows = await asRep(jwt, `contacts?id=eq.${encodeURIComponent(contactId)}&select=*,companies(hubspot_id)`);
  const k = rows?.[0];
  if (!k) return reply(404, { error: "Contact not found" });
  const p = props([["firstname", k.first_name], ["lastname", k.last_name], ["email", k.email], ["phone", k.phone], ["jobtitle", k.title], ["city", k.city]]);
  if (k.hubspot_id) {
    if (!Object.keys(p).length) return reply(200, { skipped: "Nothing to send" });
    await hs(`/crm/v3/objects/contacts/${encodeURIComponent(k.hubspot_id)}`, { method: "PATCH", body: JSON.stringify({ properties: p }) });
    return reply(200, { pushed: "updated" });
  }
  if (!k.email) return reply(200, { skipped: "HubSpot needs an email to add a contact" });
  const owner = await repOwnerId(jwt);
  let hsId: string | null = null, linked = false;
  try {
    const made = await hs(`/crm/v3/objects/contacts`, { method: "POST", body: JSON.stringify({ properties: { ...p, ...(owner ? { hubspot_owner_id: owner } : {}) } }) });
    hsId = String(made.id);
  } catch (e) {
    hsId = existingId(e as Error);
    if (!hsId) throw e;
    // HubSpot already has this email. Shared inbox: HubSpot keeps one person per email, so don't overwrite or double-link.
    const taken = await asRep(jwt, `contacts?hubspot_id=eq.${hsId}&select=id`);
    if (taken?.length) return reply(200, { skipped: "Shared inbox. HubSpot keeps one person per email, so this name stays in the toolkit only." });
    linked = true;
  }
  if (k.companies?.hubspot_id) {
    await hs(`/crm/v4/objects/contacts/${hsId}/associations/default/companies/${k.companies.hubspot_id}`, { method: "PUT" });
  }
  await asRep(jwt, `contacts?id=eq.${encodeURIComponent(contactId)}`, { method: "PATCH", body: JSON.stringify({ hubspot_id: hsId, in_hubspot: true }) });
  return reply(200, { pushed: linked ? "linked" : "created", hubspot_id: hsId });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  let body: any = {};
  try { body = await req.json(); } catch { /* empty body */ }

  if (body.action === "push" || body.action === "push_company") {
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!jwt || jwt === PUBLISHABLE) return reply(401, { error: "Log in first" });
    try {
      return body.action === "push"
        ? await pushContact(jwt, String(body.contact_id || ""))
        : await pushCompany(jwt, String(body.company_id || ""));
    } catch (e) {
      return reply(502, { error: (e as Error).message });
    }
  }

  if (body.action === "sync") {
    const secret = req.headers.get("x-sync-secret") || "";
    if (!secret) return reply(401, { error: "Not allowed" });
    try {
      const counts = await sync(secret);
      return reply(200, { ok: true, counts });
    } catch (e) {
      const msg = (e as Error).message;
      try { await rpc("hs_fail", { p_secret: secret, p_message: msg }); } catch { /* wrong secret: nothing to log */ }
      return reply(500, { ok: false, error: msg });
    }
  }
  return reply(400, { error: "Unknown action" });
});
