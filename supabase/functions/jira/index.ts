// Fonction Supabase « jira » : LECTURE SEULE, ne modifie rien dans Jira.
// - Corps vide {}                                  → test de connexion : compte Jira utilisé par la fonction
// - { email: "prenom.nom@…", nom?: "Prénom Nom" }  → bugs Jira dont cette personne est le rapporteur
//     + ouverts: true   → seulement les bugs non terminés
//     + jours: 180      → seulement les bugs créés depuis N jours (défaut : tous)
//   La personne est retrouvée dans Jira par son e-mail, puis par son nom si l'e-mail ne donne rien.
// - { action: "equipe", jours?: 7 }                → bugs créés depuis N jours (7 par défaut, 31 au plus) dont le
//     rapporteur fait partie de l'équipe Support SPC (module J-semaine du tableau de bord). Même requête que le choix
//     « Support SPC » de l'ancien outil (support-dashboard) : tous les statuts, tous les projets.
// - { action: "zendesk", tickets: ["1291158", ...] } → pour chaque ticket Zendesk (200 au plus), les tickets Jira qui
//     lui sont liés, lus dans le champ Jira « Zendesk Ticket IDs » que remplit l'application Zendesk Support for Jira
//     (vérifié le 01/12 : la recherche JQL sur ce champ fonctionne). Une requête Jira par lot de 50 tickets, aucune
//     requête Zendesk. → { champ, liens: { "1291158": [{ cle, statut, etat, resume }] } }
// - { action: "recherche", statuses?, reporter_ids?, assignee_ids?, versions?, fixversions?, clients?, products?, project?,
//     all_reporters?, period?, date_from?, date_to?, suivant? } → UNE page (100 au plus) de la recherche de l'ancien tableau
//     de bord (support-dashboard, server.js, /api/bugs), avec les mêmes filtres et la même requête JQL. Ajoutée le 09/12
//     pour la page jira.html du nouveau tableau de bord, ouverte à tous les comptes. La page relance l'appel avec
//     « suivant » (jeton de la page suivante) jusqu'à la fin. → { jql, domaine, issues (tickets Jira bruts), suivant }
// Même requête que support-dashboard : types Bug et Request, champs Produit (customfield_10136) et Client (customfield_10263).
//
// Secrets à créer dans Supabase (Edge Functions > Secrets) :
//   JIRA_DOMAIN   (ex. imawebgroup.atlassian.net)
//   JIRA_EMAIL    (e-mail du compte Atlassian qui a créé le jeton)
//   JIRA_TOKEN    (jeton API Atlassian, confidentiel)
// Test depuis le tableau de bord : en-tête « x-cle-admin » = clé secrète du projet.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cle-admin",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const MAX = 300; // bugs renvoyés au plus

// Équipe Support SPC : comptes Jira (Atlassian) des rapporteurs, repris tels quels de l'ancien outil
// (support-dashboard, server.js, liste REPORTERS : 13 comptes). L'ancien outil affiche 14 noms : un membre manque
// peut-être ici. Pour ajouter quelqu'un : l'identifiant de son compte Jira (à la fin de l'adresse de son profil Jira).
const EQUIPE_SPC = [
  "62de9675831f463d28e858e5",
  "62de96759974783acc34b8bb",
  "61fa62fbf5f5b80070c782b7",
  "61f2611125edab006a2275fb",
  "6347a867188e713215502582",
  "62de96789e39d087ee5be8b9",
  "62de96799974783acc34b8bf",
  "712020:e87e8ac7-e08a-4904-b70b-5af3eb773c48",
  "712020:c9f7bfb1-1073-4069-baa2-de5b210b3108",
  "62e2375dbc2c449f3d946db2",
  "63ce4a13d73cd1e44e214942",
  "712020:64032dae-b609-4479-9505-f03cd5cd1c59",
  "712020:3e737f29-0bc6-431c-a821-9d4728579348",
];
// Membres ajoutés par leur nom exact dans Jira (21/12), quand l'identifiant du compte n'est pas connu : il est retrouvé au
// premier appel, puis gardé en mémoire. Nom introuvable : l'équipe reste celle de EQUIPE_SPC (nouvel essai 10 minutes après).
const EQUIPE_SPC_NOMS = ["Diogo RIBEIRO DA COSTA"];
let equipeCache: { ids: string[]; fin: number } | null = null;
async function equipeSpc(): Promise<string[]> {
  if (equipeCache && Date.now() < equipeCache.fin) return equipeCache.ids;
  const trouves = await Promise.all(EQUIPE_SPC_NOMS.map(async (nom) => {
    try {
      const p: any = await trouverPersonne("", nom);
      if (p.trouve) return String(p.compte_id);
      console.warn("Équipe Support SPC : " + p.raison);
    } catch (e) { console.warn("Équipe Support SPC : " + nom + " non recherché : " + (e as Error).message); }
    return "";
  }));
  const ids = [...new Set([...EQUIPE_SPC, ...trouves.filter(Boolean)])];
  equipeCache = { ids, fin: trouves.every(Boolean) ? Infinity : Date.now() + 10 * 60 * 1000 };
  return ids;
}
const FIELDS = ["summary", "issuetype", "status", "priority", "created", "updated", "assignee", "reporter", "customfield_10136", "customfield_10263", "fixVersions", "versions"];

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

// Utilisateur connecté au programme (membre de l'application), ou test du tableau de bord avec l'en-tête « x-cle-admin »
// Renvoie l'appelant (e-mail et profil : supervision, n1, n2 ; voir supabase/017_tdb_profils.sql), ou null.
// Avant la mise à jour 017 (fonction SQL tdb_profil absente), tout le monde garde les droits d'avant.
type Appelant = { email: string; profil: string };
async function allowed(req: Request): Promise<Appelant | null> {
  const url = Deno.env.get("SUPABASE_URL");
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (token) {
    const r = await fetch(url + "/auth/v1/user", {
      headers: { Authorization: "Bearer " + token, apikey: Deno.env.get("SUPABASE_ANON_KEY") || "" },
    });
    if (r.ok) {
      const u = await r.json().catch(() => ({}));
      const h = { Authorization: "Bearer " + token, apikey: Deno.env.get("SUPABASE_ANON_KEY") || "", "Content-Type": "application/json" };
      const m = await fetch(url + "/rest/v1/rpc/is_member", { method: "POST", headers: h, body: "{}" });
      if (m.ok && (await m.json().catch(() => false)) === true) {
        const p = await fetch(url + "/rest/v1/rpc/tdb_profil", { method: "POST", headers: h, body: "{}" });
        const profil = p.ok ? String(await p.json().catch(() => "n1")) : p.status === 404 ? "supervision" : "n1";
        return { email: String(u.email || ""), profil: ["supervision", "n1", "n2"].includes(profil) ? profil : "n1" };
      }
    }
  }
  const key = (req.headers.get("x-cle-admin") || "").trim();
  if (!key) return null;
  const h: Record<string, string> = { apikey: key };
  if (key.startsWith("eyJ")) h.Authorization = "Bearer " + key;
  const a = await fetch(url + "/auth/v1/admin/users?per_page=1", { headers: h });
  return a.ok ? { email: "", profil: "supervision" } : null;
}

// Appel à Jira (authentification Basic e-mail + jeton) ; réessaie sur 429 (trop de requêtes), 3 fois au plus
async function jira(path: string, body?: unknown) {
  const domain = String(Deno.env.get("JIRA_DOMAIN") || "").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const auth = "Basic " + btoa(Deno.env.get("JIRA_EMAIL") + ":" + Deno.env.get("JIRA_TOKEN"));
  for (let i = 0; ; i++) {
    const r = await fetch("https://" + domain + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: auth, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429 && i < 3) {
      await new Promise((res) => setTimeout(res, Math.min(Number(r.headers.get("Retry-After")) || 2 * (i + 1), 30) * 1000));
      continue;
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error("Jira " + r.status + " sur " + path.split("?")[0] + " : " + (j.errorMessages?.[0] || j.message || JSON.stringify(j)));
    return j;
  }
}

const norm = (s: unknown) => String(s ?? "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");
// Valeur lisible d'un champ personnalisé (liste, liste multiple, texte)
const lisible = (v: any): string =>
  v == null ? "" : Array.isArray(v) ? v.map(lisible).filter(Boolean).join(", ") : typeof v === "object" ? String(v.value ?? v.name ?? v.displayName ?? "") : String(v);

// Tous les bugs d'une requête JQL, par pages de 100, MAX au plus ; limite = vrai si on s'est arrêté à MAX
async function chercher(jql: string) {
  const issues: any[] = [];
  let next: string | undefined;
  do {
    const j: any = await jira("/rest/api/3/search/jql", { jql, maxResults: 100, fields: FIELDS, ...(next ? { nextPageToken: next } : {}) });
    issues.push(...(j.issues || []));
    next = j.nextPageToken || undefined;
    if (!(j.issues || []).length) break;
  } while (next && issues.length < MAX);
  return { issues: issues.slice(0, MAX), limite: issues.length >= MAX };
}

// Bug tel que renvoyé au tableau de bord
function versBug(i: any, domain: string) {
  const f = i.fields || {};
  return {
    cle: i.key,
    type: f.issuetype?.name || "", // Bug ou Request
    resume: f.summary || "",
    statut: f.status?.name || "",
    etat: f.status?.statusCategory?.key || "", // new = à faire, indeterminate = en cours, done = terminé
    priorite: f.priority?.name || "",
    cree_le: f.created || "",
    maj_le: f.updated || "",
    assigne: f.assignee?.displayName || "",
    rapporteur: f.reporter?.displayName || "",
    produit: lisible(f.customfield_10136),
    client: lisible(f.customfield_10263),
    version_corrective: lisible(f.fixVersions),
    version_affectee: lisible(f.versions), // champ « Version(s) affectée(s) » de Jira
    lien: "https://" + domain + "/browse/" + i.key,
  };
}

// Identifiant du champ Jira « Zendesk Ticket IDs » (ex. customfield_10500), cherché par son nom dans la liste des champs
// Jira, puis gardé en mémoire tant que l'instance vit (il ne change pas).
let champZendeskCache: string | null = null;
async function champZendesk(): Promise<string | null> {
  if (champZendeskCache) return champZendeskCache;
  const champs: any[] = await jira("/rest/api/3/field");
  const f = (Array.isArray(champs) ? champs : []).find((c) => norm(c.name) === "zendesk ticket ids");
  champZendeskCache = f ? String(f.id) : null;
  return champZendeskCache;
}

// Tickets Jira liés à des tickets Zendesk (action « zendesk »)
const MAX_TICKETS_ZENDESK = 200;
async function liensZendesk(tickets: string[], domain: string) {
  const champ = await champZendesk();
  if (!champ) throw new Error("champ « Zendesk Ticket IDs » introuvable dans Jira");
  const num = champ.replace(/^customfield_/, "");
  const liens: Record<string, { cle: string; statut: string; etat: string; resume: string; lien: string }[]> = {};
  for (let i = 0; i < tickets.length; i += 50) {
    const lot = tickets.slice(i, i + 50), dansLot = new Set(lot);
    const jql = "(" + lot.map((id) => "cf[" + num + "] ~ \"" + id + "\"").join(" OR ") + ") ORDER BY updated DESC";
    let next: string | undefined, pages = 0;
    do {
      const j: any = await jira("/rest/api/3/search/jql", { jql, maxResults: 100, fields: ["summary", "status", champ], ...(next ? { nextPageToken: next } : {}) });
      for (const issue of j.issues || []) {
        const f = issue.fields || {};
        // Valeur du champ : texte ou liste selon la configuration ; on n'en garde que les numéros demandés (la recherche
        // « ~ » est une recherche de mots : ce contrôle écarte toute correspondance approximative)
        const nums = new Set((JSON.stringify(f[champ] ?? "").match(/\d+/g) || []).filter((n) => dansLot.has(n)));
        for (const n of nums) {
          (liens[n] ||= []).push({ cle: issue.key, statut: f.status?.name || "", etat: f.status?.statusCategory?.key || "",
            resume: f.summary || "", lien: "https://" + domain + "/browse/" + issue.key });
        }
      }
      next = j.nextPageToken || undefined;
      if (!(j.issues || []).length) break;
    } while (next && ++pages < 5);
  }
  return { champ, liens };
}

// Retrouve la personne dans Jira : par e-mail d'abord, puis par nom
async function trouverPersonne(email: string, nom: string) {
  const essais: [string, string][] = [];
  if (email) essais.push(["email", email]);
  if (nom) essais.push(["nom", nom]);
  for (const [par, q] of essais) {
    const list: any[] = await jira("/rest/api/3/user/search?maxResults=20&query=" + encodeURIComponent(q));
    const humains = (Array.isArray(list) ? list : []).filter((u) => u.accountType === "atlassian" && u.active !== false);
    const exacts = humains.filter((u) => par === "email" ? norm(u.emailAddress) === norm(q) || humains.length === 1 : norm(u.displayName) === norm(q));
    if (exacts.length === 1) return { trouve: true, par, compte_id: exacts[0].accountId, nom: exacts[0].displayName };
    if (exacts.length > 1) return { trouve: false, raison: "plusieurs comptes Jira correspondent à « " + q + " »" };
  }
  return { trouve: false, raison: "aucun compte Jira trouvé pour " + [email, nom].filter(Boolean).join(" / ") };
}

// ---------- Recherche de l'ancien tableau de bord (action « recherche », 09/12) ----------
// Statuts Jira (id, nom), relus toutes les 10 minutes. Comme l'ancien serveur, on filtre par identifiant de statut : la
// recherche JQL par nom de statut est peu fiable dans Jira (noms accentués ou en double).
let statutsCache: { data: { id: string; name: string }[]; ts: number } | null = null;
async function idsStatuts(noms: string[]) {
  if (!statutsCache || Date.now() - statutsCache.ts > 10 * 60 * 1000) {
    const l: any = await jira("/rest/api/3/status");
    statutsCache = { data: (Array.isArray(l) ? l : []).map((x: any) => ({ id: String(x.id), name: String(x.name) })), ts: Date.now() };
  }
  return [...new Set(statutsCache.data.filter((x) => noms.includes(x.name)).map((x) => x.id))];
}
// Liste reçue en tableau ou en texte « a,b,c » ; texte entre guillemets pour le JQL (guillemets et \ échappés)
const listeDe = (v: unknown): string[] => (Array.isArray(v) ? v : String(v ?? "").split(","))
  .map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 200);
const jqlTexte = (x: string) => JSON.stringify(x);
const estCompte = (x: string) => /^[A-Za-z0-9:_-]{1,128}$/.test(x); // identifiant de compte Jira
const estDate = (x: string) => /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(x);
async function recherche(body: any, domain: string) {
  const c = ["issuetype IN (Bug, Request)"];
  const rapporteurs = listeDe(body.reporter_ids).filter(estCompte), assignes = listeDe(body.assignee_ids).filter(estCompte);
  if (rapporteurs.length) c.push("reporter IN (" + rapporteurs.map(jqlTexte).join(",") + ")");
  else if (!body.all_reporters || body.all_reporters === "false") c.push("reporter IN (" + (await equipeSpc()).map(jqlTexte).join(",") + ")");
  if (assignes.length) c.push("assignee IN (" + assignes.map(jqlTexte).join(",") + ")");
  const statuts = listeDe(body.statuses);
  if (statuts.length) {
    const ids = await idsStatuts(statuts);
    // Aucun nom reconnu : aucun résultat (comme l'ancien serveur), plutôt que tous les tickets
    c.push("status IN (" + (ids.length ? ids.join(",") : "-1") + ")");
  }
  const champs: [string, string][] = [["versions", "affectedVersion"], ["fixversions", "fixVersion"], ["clients", "cf[10263]"], ["products", "cf[10136]"]];
  for (const [cle, jql] of champs) { const l = listeDe(body[cle]); if (l.length) c.push(jql + " IN (" + l.map(jqlTexte).join(",") + ")"); }
  const projet = String(body.project || "").trim();
  if (projet) c.push("project = " + jqlTexte(projet));
  const du = String(body.date_from || "").trim(), au = String(body.date_to || "").trim();
  if (du && estDate(du)) {
    c.push("created >= " + jqlTexte(du));
    if (au && estDate(au)) c.push("created <= " + jqlTexte(au));
  } else if (Number(body.period) > 0) {
    c.push("created >= -" + Math.min(Math.floor(Number(body.period)), 3650) + "d");
  }
  const jql = c.join(" AND ") + " ORDER BY created DESC";
  const suivant = typeof body.suivant === "string" && body.suivant ? body.suivant : undefined;
  const j: any = await jira("/rest/api/3/search/jql", { jql, maxResults: 100, fields: FIELDS, ...(suivant ? { nextPageToken: suivant } : {}) });
  const issues = j.issues || [];
  return { jql, domaine: domain, issues, suivant: issues.length ? (j.nextPageToken || null) : null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ erreur: "Méthode non autorisée" }, 405);
  const qui = await allowed(req);
  if (!qui) return reply({ erreur: "Non connecté" }, 401);
  if (!Deno.env.get("JIRA_DOMAIN") || !Deno.env.get("JIRA_EMAIL") || !Deno.env.get("JIRA_TOKEN")) {
    return reply({ erreur: "Secrets Jira manquants (JIRA_DOMAIN, JIRA_EMAIL, JIRA_TOKEN)" }, 500);
  }
  const body = await req.json().catch(() => ({}));
  // Profils N1 et N2 (017) : bugs dont ILS sont le rapporteur seulement (leur adresse e-mail de connexion)
  const supervision = qui.profil === "supervision";
  if (!body.action && !supervision && !qui.email) return reply({ erreur: "Compte sans adresse e-mail : bugs introuvables" }, 403);
  const email = supervision ? String(body.email || "").trim() : qui.email;
  const nom = supervision ? String(body.nom || "").trim() : "";
  const domain = String(Deno.env.get("JIRA_DOMAIN")).replace(/^https?:\/\//, "").replace(/\/.*$/, "");

  try {
    // Bugs de l'équipe Support SPC créés depuis N jours (module J-semaine)
    if (body.action === "equipe") {
      const jours = Math.min(Math.max(Math.floor(Number(body.jours) || 7), 1), 31);
      const jql = "issuetype IN (Bug, Request) AND reporter IN (" + (await equipeSpc()).map((id) => JSON.stringify(id)).join(",") + ")" +
        " AND created >= -" + jours + "d ORDER BY created DESC";
      const { issues, limite } = await chercher(jql);
      const bugs = issues.map((i) => versBug(i, domain));
      return reply({ jours, total: bugs.length, limite_atteinte: limite || undefined, bugs });
    }
    // Tickets Jira liés à des tickets Zendesk (colonne « Jira » de Z-ouvert et Z-pause)
    if (body.action === "zendesk") {
      const tickets = [...new Set((Array.isArray(body.tickets) ? body.tickets : [])
        .map((x: unknown) => String(x ?? "").trim()).filter((x: string) => /^\d+$/.test(x)))] as string[];
      if (tickets.length > MAX_TICKETS_ZENDESK) return reply({ erreur: "Trop de tickets : " + MAX_TICKETS_ZENDESK + " au plus par appel." }, 400);
      if (!tickets.length) return reply({ liens: {} });
      return reply(await liensZendesk(tickets, domain));
    }
    // Statut de bugs donnés par leur clé (liens trouvés côté Zendesk, module Incohérence Zendesk/Jira) — ajouté le 03/12.
    // { cles: ["ACTO-1", ...] } (100 au plus) → { bugs: { "ACTO-1": { cle, statut, etat, resume, lien } }, inaccessibles: [...] }
    // Lecture groupée (bulkfetch) : une clé inexistante ou d'un projet invisible pour le compte Jira est rangée dans
    // « inaccessibles » au lieu de faire échouer toute la lecture.
    if (body.action === "cles") {
      const cles = [...new Set((Array.isArray(body.cles) ? body.cles : [])
        .map((x: unknown) => String(x ?? "").trim().toUpperCase()).filter((x: string) => /^[A-Z][A-Z0-9_]*-\d+$|^\d+$/.test(x)))] as string[];
      if (cles.length > 100) return reply({ erreur: "Trop de clés : 100 au plus par appel." }, 400);
      if (!cles.length) return reply({ bugs: {}, inaccessibles: [] });
      const j: any = await jira("/rest/api/3/issue/bulkfetch", { issueIdsOrKeys: cles, fields: ["summary", "status"] });
      const bugs: Record<string, unknown> = {};
      for (const i of j.issues || []) {
        const f = i.fields || {};
        const b = { cle: i.key, statut: f.status?.name || "", etat: f.status?.statusCategory?.key || "", resume: f.summary || "",
          lien: "https://" + domain + "/browse/" + i.key };
        bugs[i.key] = b; bugs[String(i.id)] = b; // retrouvable par clé ou par identifiant numérique
      }
      return reply({ bugs, inaccessibles: cles.filter((c) => !bugs[c]) });
    }
    // Recherche de l'ancien tableau de bord (page jira.html), ouverte à tous les comptes : une page de résultats par appel
    if (body.action === "recherche") return reply(await recherche(body, domain));
    if (body.action) return reply({ erreur: "Action inconnue : " + body.action + " (equipe, zendesk, cles, recherche)" }, 400);

    // Test de connexion
    if (!email && !nom) {
      const me = await jira("/rest/api/3/myself");
      return reply({ connexion: { ok: true, compte: me.displayName, domaine: String(Deno.env.get("JIRA_DOMAIN")).replace(/^https?:\/\//, "").replace(/\/.*$/, "") } });
    }

    const p: any = await trouverPersonne(email, nom);
    if (!p.trouve) return reply({ personne: p, total: 0, bugs: [] });

    const cond = ["issuetype IN (Bug, Request)", "reporter = " + JSON.stringify(p.compte_id)];
    if (body.ouverts) cond.push("statusCategory != Done");
    const jours = Math.floor(Number(body.jours) || 0);
    if (jours > 0) cond.push("created >= -" + Math.min(jours, 3650) + "d");
    const jql = cond.join(" AND ") + " ORDER BY created DESC";
    const { issues, limite } = await chercher(jql);
    const bugs = issues.map((i) => versBug(i, domain));
    return reply({
      personne: p, jql, total: bugs.length, limite_atteinte: limite || undefined,
      ouverts: bugs.filter((b) => b.etat !== "done").length, bugs,
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e) }, 502);
  }
});
