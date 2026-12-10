// upload-image: saves a picture from the toolkit into the public GitHub repo sbp-mail-images.
// Needs the secret GITHUB_TOKEN (fine-grained, Contents read/write on that repo only).

const REPO = "Abhyuday2103/sbp-mail-images";
const PUBLISHABLE = "sb_publishable_FD8MNOxsYDUhZKLXzE182A_GIJ0b_3x"; // public key, same one the web page uses
const SITE = "https://abhyuday2103.github.io/sbp-mail-images/";
const MAX_BYTES = 3 * 1024 * 1024;
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "POST only" });

  // only logged-in toolkit users
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const base = Deno.env.get("SUPABASE_URL") || "https://nglfnbzfpvapoeuqayrz.supabase.co";
  const who = await fetch(`${base}/auth/v1/user`, { headers: { apikey: PUBLISHABLE, Authorization: `Bearer ${jwt}` } });
  if (!jwt || !who.ok) return reply(401, { error: "Log in first" });
  const u = { user: await who.json() as { id: string; email: string } };

  let body: { data?: string; ext?: string };
  try { body = await req.json(); } catch { return reply(400, { error: "Bad request" }); }
  const ext = body.ext === "png" ? "png" : "jpg";
  const b64 = String(body.data || "").replace(/^data:[^,]+,/, "");
  if (!b64 || b64.length * 0.75 > MAX_BYTES) return reply(413, { error: "Picture missing or over 3 MB" });

  const token = Deno.env.get("GITHUB_TOKEN");
  if (!token) return reply(500, { error: "GITHUB_TOKEN secret is not set in Supabase" });

  const d = new Date();
  const path = `img/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${u.user.id.slice(0, 8)}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.${ext}`;
  const gh = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "sbp-mail-toolkit",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ message: `Picture from ${u.user.email}`, content: b64, branch: "main" }),
  });
  if (!gh.ok) {
    const t = await gh.text();
    return reply(502, { error: `GitHub said ${gh.status}`, detail: t.slice(0, 300) });
  }
  return reply(200, { url: SITE + path });
});
