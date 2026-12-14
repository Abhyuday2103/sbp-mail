// hubspot: two jobs for the SBP Mail Toolkit.
//  sync: called every hour by the database (and by "Sync now"). Pulls owners, companies and contacts from HubSpot.
//  push: called by the toolkit when a rep edits a contact. Sends the changed details to HubSpot. Never sends blanks.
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

  // 2. companies owned by toolkit reps
  const companies: any[] = [];
  for (let i = 0; i < mapped.length; i += 100) {
    let next = "";
    do {
      const r = await hs(`/crm/v3/objects/companies/search`, {
        method: "POST",
        body: JSON.stringify({
          filterGroups: [{ filters: [{ propertyName: "hubspot_owner_id", operator: "IN", values: mapped.slice(i, i + 100) }] }],
          properties: ["name", "domain", "hubspot_owner_id", "address", "city", "state", "zip"],
          limit: 100, ...(next ? { after: next } : {}),
        }),
      });
      for (const c of r.results || []) {
        const p = c.properties || {};
        companies.push({ id: String(c.id), name: p.name, domain: p.domain, owner_id: p.hubspot_owner_id, address: p.address, city: p.city, state: p.state, zip: p.zip });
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
        properties: ["firstname", "lastname", "email", "phone", "mobilephone", "jobtitle", "city", "lastmodifieddate"],
        inputs: ids.slice(i, i + 100).map((id) => ({ id })),
      }),
    });
    for (const k of r.results || []) {
      const p = k.properties || {};
      contacts.push({
        id: String(k.id), company_id: contactCompany.get(String(k.id)),
        firstname: p.firstname, lastname: p.lastname, email: p.email, phone: p.phone, mobilephone: p.mobilephone,
        jobtitle: p.jobtitle, city: p.city, updated: p.lastmodifieddate || k.updatedAt,
      });
    }
  }

  // 5. hand it all to the database in one go
  return await rpc("hs_apply", { p_secret: secret, p: { owners, companies, contacts } });
}

/* ───────── push one contact edit ───────── */
async function push(jwt: string, contactId: string) {
  // read the contact as the rep, so a rep can only push their own contacts
  const res = await fetch(`${BASE}/rest/v1/contacts?id=eq.${encodeURIComponent(contactId)}&select=*`, {
    headers: { apikey: PUBLISHABLE, Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) return reply(401, { error: "Log in first" });
  const rows = await res.json();
  const k = rows[0];
  if (!k) return reply(404, { error: "Contact not found" });
  if (!k.hubspot_id) return reply(200, { skipped: "Not in HubSpot yet" });
  const props: Record<string, string> = {};
  const put = (hsName: string, v: unknown) => { if (v !== null && v !== undefined && String(v).trim() !== "") props[hsName] = String(v).trim(); };
  put("firstname", k.first_name); put("lastname", k.last_name); put("email", k.email);
  put("phone", k.phone); put("jobtitle", k.title); put("city", k.city);
  if (!Object.keys(props).length) return reply(200, { skipped: "Nothing to send" });
  try {
    await hs(`/crm/v3/objects/contacts/${encodeURIComponent(k.hubspot_id)}`, { method: "PATCH", body: JSON.stringify({ properties: props }) });
  } catch (e) {
    return reply(502, { error: (e as Error).message });
  }
  return reply(200, { pushed: Object.keys(props) });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  let body: any = {};
  try { body = await req.json(); } catch { /* empty body */ }

  if (body.action === "push") {
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!jwt || jwt === PUBLISHABLE) return reply(401, { error: "Log in first" });
    return await push(jwt, String(body.contact_id || ""));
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
