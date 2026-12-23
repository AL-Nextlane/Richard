// Fonction Supabase « gateway » : LECTURE SEULE. Version du Gateway (DMS Gateway) installé chez un client.
// Reprise de Gateway-Chaos-Helper (api/gateway.js et api/clients.js, hébergés sur Vercel) pour le module gateway-dealer
// du tableau de bord support.
// - Corps vide {} ou { action: "clients" }            → { clients: ["Nom 1", "Nom 2", ...] } (noms seulement)
// - { action: "version", client: "Nom" }              → { client, version, dms, provider }
// - { action: "version", subscriber: "F3C8A1D2-…" }    → idem, à partir de l'identifiant d'abonné (Subscriber ID)
// - { action: "dealers" }                             → { dealers: [[code, societe, groupe, marque], ...] } : annuaire des codes
//     dealer (table code_dealer, voir 013_code_dealer.sql), en entier : la page cherche elle-même (environ 1 300 lignes)
// - { action: "disponible", installee?: "1.10.8.1" } → version du Gateway disponible au téléchargement (23/12) :
//     { availableVersion, updateUrl, publishedAt, installedVersion, updateAvailable, checkedAt } ; en cas d'échec
//     { error } (et « erreur », lu par le tableau de bord) avec un code HTTP d'erreur. Voir la section en fin de fichier.
// La version est lue auprès d'un webhook n8n : GET <N8N_WEBHOOK_URL>/<subscriber> → { Version, DMS, PROVIDER }.
//
// Secrets à créer dans Supabase (Edge Functions > Secrets), mêmes valeurs que dans Vercel pour Gateway-Chaos-Helper :
//   N8N_WEBHOOK_URL   adresse du webhook n8n, SANS le subscriber à la fin (confidentielle : elle donne accès au webhook)
//   GATEWAY_CLIENTS   liste des clients en JSON : [{ "name": "Nom", "subscriber": "F3C8A1D2-…" }, ...]
//   GATEWAY_MAJ_URI   adresse du JSON de mise à jour (clé « UpdateUri » de updSettings.json, à côté de AutoUpdater.exe)
//   GATEWAY_MAJ_LOGIN, GATEWAY_MAJ_MOT_DE_PASSE  facultatifs : « CredentialLogin » / « CredentialPassword » de
//                     updSettings.json, utilisés seulement si l'adresse répond 401 ou 403 (jamais renvoyés ni journalisés)
// Les identifiants d'abonné ne sont jamais renvoyés à la page : seulement les noms des clients.
// Test depuis le tableau de bord : en-tête « x-cle-admin » = clé secrète du projet.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cle-admin",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const DELAI_N8N = 20_000; // ms : au-delà, le webhook n8n est considéré comme ne répondant pas

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

// Utilisateur connecté au programme (membre de l'application), ou test du tableau de bord avec l'en-tête « x-cle-admin »
// (même contrôle que les fonctions jira et zendesk-tableau)
async function allowed(req: Request): Promise<boolean> {
  const url = Deno.env.get("SUPABASE_URL");
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (token) {
    const r = await fetch(url + "/auth/v1/user", {
      headers: { Authorization: "Bearer " + token, apikey: Deno.env.get("SUPABASE_ANON_KEY") || "" },
    });
    if (r.ok) {
      const m = await fetch(url + "/rest/v1/rpc/is_member", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, apikey: Deno.env.get("SUPABASE_ANON_KEY") || "", "Content-Type": "application/json" },
        body: "{}",
      });
      if (m.ok && (await m.json().catch(() => false)) === true) return true;
    }
  }
  const key = (req.headers.get("x-cle-admin") || "").trim();
  if (!key) return false;
  const h: Record<string, string> = { apikey: key };
  if (key.startsWith("eyJ")) h.Authorization = "Bearer " + key;
  const a = await fetch(url + "/auth/v1/admin/users?per_page=1", { headers: h });
  return a.ok;
}

// Annuaire des codes dealer (table code_dealer, lue avec la clé de service), par pages de 1000 (limite de l'API Supabase).
// Gardé en mémoire tant que l'instance vit (quelques minutes au plus) : l'annuaire change rarement.
let dealersMemo: { t: number; rows: string[][] } | null = null;
const DUREE_DEALERS = 5 * 60_000; // ms
async function dealers(): Promise<string[][]> {
  if (dealersMemo && Date.now() - dealersMemo.t < DUREE_DEALERS) return dealersMemo.rows;
  const url = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const rows: string[][] = [];
  for (let debut = 0; ; debut += 1000) {
    const r = await fetch(url + "/rest/v1/code_dealer?select=code,societe,groupe,marque&order=id&limit=1000&offset=" + debut, {
      headers: { apikey: key, Authorization: "Bearer " + key },
    });
    if (!r.ok) throw new Error("table code_dealer illisible (" + r.status + ") : " + (await r.text()).slice(0, 200));
    const page = await r.json();
    for (const d of page) rows.push([d.code, d.societe, d.groupe, d.marque]);
    if (page.length < 1000) break;
  }
  if (rows.length) dealersMemo = { t: Date.now(), rows }; // table vide (pas encore remplie) : relue à chaque appel
  return rows;
}

// Liste des clients (secret GATEWAY_CLIENTS) : [{ name, subscriber }]
function clients(): { name: string; subscriber: string }[] {
  const raw = Deno.env.get("GATEWAY_CLIENTS");
  if (!raw) return [];
  const liste = JSON.parse(raw);
  if (!Array.isArray(liste)) throw new Error("GATEWAY_CLIENTS doit être une liste JSON");
  return liste.filter((c) => c && c.name && c.subscriber).map((c) => ({ name: String(c.name), subscriber: String(c.subscriber) }));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ erreur: "Méthode non autorisée" }, 405);
  if (!(await allowed(req))) return reply({ erreur: "Non connecté" }, 401);
  const body = await req.json().catch(() => ({}));

  // Version disponible au téléchargement : ne dépend pas de la liste des clients
  if (body.action === "disponible") return await actionDisponible(body);

  // Annuaire des codes dealer : ne dépend pas de la liste des clients
  if (body.action === "dealers") {
    try { return reply({ dealers: await dealers() }); }
    catch (e) { return reply({ erreur: "Codes dealer : " + String((e as Error).message || e) }, 502); }
  }

  let liste: { name: string; subscriber: string }[];
  try { liste = clients(); }
  catch (_e) { return reply({ erreur: "Secret GATEWAY_CLIENTS invalide (JSON attendu : [{ \"name\": …, \"subscriber\": … }])" }, 500); }

  // Liste des clients : noms seulement, triés
  if (!body.action || body.action === "clients") {
    return reply({ clients: liste.map((c) => c.name).sort((a, b) => a.localeCompare(b, "fr")) });
  }
  if (body.action !== "version") return reply({ erreur: "Action inconnue : " + body.action + " (clients, version, dealers, disponible)" }, 400);

  const webhook = String(Deno.env.get("N8N_WEBHOOK_URL") || "").replace(/\/+$/, "");
  if (!webhook) return reply({ erreur: "Secret N8N_WEBHOOK_URL manquant" }, 500);

  // Abonné : par nom de client (liste GATEWAY_CLIENTS), sinon identifiant saisi
  let subscriber = "", libelle = "";
  const client = String(body.client || "").trim();
  if (client) {
    const c = liste.find((x) => x.name === client);
    if (!c) return reply({ erreur: "Client « " + client + " » introuvable dans la liste" }, 404);
    subscriber = c.subscriber; libelle = c.name;
  } else {
    subscriber = String(body.subscriber || "").trim();
    // Identifiant d'abonné : lettres, chiffres et tirets seulement (il est ajouté à l'adresse du webhook)
    if (!/^[0-9A-Za-z-]{8,64}$/.test(subscriber)) return reply({ erreur: "Indiquer client, ou subscriber (lettres, chiffres et tirets)" }, 400);
    libelle = subscriber;
  }

  try {
    const r = await fetch(webhook + "/" + encodeURIComponent(subscriber), { signal: AbortSignal.timeout(DELAI_N8N) });
    if (!r.ok) throw new Error("n8n a répondu " + r.status);
    const d = await r.json().catch(() => { throw new Error("réponse n8n illisible"); });
    return reply({ client: libelle, version: d?.Version || "N/A", dms: d?.DMS || "N/A", provider: d?.PROVIDER || "N/A" });
  } catch (e) {
    const msg = (e as Error).name === "TimeoutError" ? "n8n ne répond pas (plus de " + DELAI_N8N / 1000 + " s)" : String((e as Error).message || e);
    return reply({ erreur: "Gateway : " + msg, client: libelle }, 502);
  }
});

// ===================== Version du Gateway disponible au téléchargement (23/12) =====================
// Source : le JSON de l'AutoUpdater (secret GATEWAY_MAJ_URI) → { UpdateUrl, UpdateVersion }. HTTPS seulement (TLS 1.2 ou
// plus : le minimum de Deno), 10 s au plus. Sans authentification ; sur 401/403, nouvel essai en Basic Auth avec
// GATEWAY_MAJ_LOGIN / GATEWAY_MAJ_MOT_DE_PASSE. Réponse réussie gardée 5 minutes (mémoire de l'instance).
const DELAI_MAJ = 10_000;
const FRAIS_MAJ = 5 * 60_000;
let majCache: { maj: number; version: string; url: string } | null = null;

// Comparaison numérique sur 4 segments (Major.Minor.Build.Revision) : « 1.10.8.1 » < « 1.11.0.0 ». null si illisible.
function segments(v: string): number[] | null {
  const p = String(v || "").trim().split(".");
  if (!p.length || p.length > 4 || p.some((x) => !/^\d+$/.test(x))) return null;
  return [0, 1, 2, 3].map((i) => Number(p[i] || 0));
}
function comparer(a: string, b: string): number | null {
  const x = segments(a), y = segments(b);
  if (!x || !y) return null;
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
// Date de publication tirée du nom du zip : Update_1.11.1.1_20261211150127.zip → « 2026-12-11T15:01:27 »
function datePublication(url: string): string | null {
  const m = String(url).match(/_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.zip(?:$|[?#])/i);
  return m ? m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4] + ":" + m[5] + ":" + m[6] : null;
}

async function lireMaj(): Promise<{ version: string; url: string }> {
  if (majCache && Date.now() - majCache.maj < FRAIS_MAJ) return majCache;
  const uri = String(Deno.env.get("GATEWAY_MAJ_URI") || "").trim();
  if (!uri) throw new Error("secret GATEWAY_MAJ_URI manquant (clé « UpdateUri » de updSettings.json)");
  if (!/^https:\/\//i.test(uri)) throw new Error("GATEWAY_MAJ_URI doit commencer par https://");
  const appel = (auth?: string) => fetch(uri, { headers: { Accept: "application/json", ...(auth ? { Authorization: auth } : {}) }, signal: AbortSignal.timeout(DELAI_MAJ) });
  let r = await appel();
  if (r.status === 401 || r.status === 403) {
    const login = Deno.env.get("GATEWAY_MAJ_LOGIN") || "", mdp = Deno.env.get("GATEWAY_MAJ_MOT_DE_PASSE") || "";
    if (!login || !mdp) throw new Error("le serveur demande une authentification (" + r.status + ") : créer GATEWAY_MAJ_LOGIN et GATEWAY_MAJ_MOT_DE_PASSE");
    await r.body?.cancel();
    r = await appel("Basic " + btoa(unescape(encodeURIComponent(login + ":" + mdp))));
  }
  if (!r.ok) throw new Error("le serveur de mise à jour a répondu " + r.status);
  const txt = (await r.text()).replace(/^\uFEFF/, "");
  let j: any;
  try { j = JSON.parse(txt); } catch { throw new Error("réponse du serveur de mise à jour illisible (JSON invalide)"); }
  const version = String(j?.UpdateVersion ?? "").trim(), url = String(j?.UpdateUrl ?? "").trim();
  if (!version) throw new Error("clé « UpdateVersion » absente de la réponse");
  if (!url) throw new Error("clé « UpdateUrl » absente de la réponse");
  majCache = { maj: Date.now(), version, url };
  return majCache;
}

async function actionDisponible(body: any): Promise<Response> {
  const checkedAt = new Date().toISOString();
  try {
    const d = await lireMaj();
    const installee = String(body.installee ?? "").trim() || null;
    const c = installee ? comparer(installee, d.version) : null;
    return reply({
      availableVersion: d.version,
      updateUrl: d.url,
      publishedAt: datePublication(d.url),
      installedVersion: installee,
      updateAvailable: c === null ? null : c < 0,
      checkedAt,
    });
  } catch (e) {
    const msg = (e as Error).name === "TimeoutError" ? "le serveur de mise à jour ne répond pas (plus de " + DELAI_MAJ / 1000 + " s)" : String((e as Error).message || e);
    return reply({ error: msg, erreur: "Version disponible : " + msg, checkedAt }, 502);
  }
}
