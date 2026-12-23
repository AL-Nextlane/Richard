// Fonction Supabase « zendesk-tableau » : LECTURE SEULE de Zendesk (aucune écriture dans Zendesk).
// La décision sur les demandes de priorisation, qui pose un tag, est dans zendesk-affecter (déplacée le 22/12).
// Sert uniquement au tableau de bord support (support-dashboard-v2). Séparée de zendesk-verif pour que les
// évolutions du tableau de bord n'obligent jamais à redéployer zendesk-verif (validation de session de l'affectation).
// - Corps vide {}                       → test de connexion : renvoie le compte Zendesk utilisé
// - { action: "agent", zendesk_id? | email?, jours? } → tickets non résolus d'un agent + compteurs
// - { action: "statuts" }               → statuts de ticket Zendesk (y compris personnalisés) et motifs de pause
// - { action: "client", groupe: "grp_c…" } → tickets sans agent (New, Open) d'un groupe client, groupes N1, N2 et CE
// - { action: "prio", vue?: "24h"|"tous" } → tickets challenge (tag ticket_challenge) sans agent, New ou Open, N1/N2/CE,
//                                          mis en prioritaire depuis moins de 24 h (ou tous), avec l'heure de mise en
//                                          prioritaire ; réponse partagée 2 minutes (table tdb_listes)
// - { action: "apercu", ids: [...] }    → début de la description de ces tickets. SEULE action utilisée par l'application
//                                          d'affectation (bulle au survol du sujet, onglet Tickets) ; si elle échoue,
//                                          l'affectation marche quand même, sans aperçu.
// - { action: "derniere", id }          → dernier commentaire du ticket (bulle au survol du tableau de bord)
// - { action: "remise" }                → tickets non pris des demandeurs de la table remise_demandeurs (module Z-remise)
// - { action: "demandeurs" }            → diagnostic : recherche chaque demandeur de remise_demandeurs dans Zendesk
// - { action: "pauses" }                → tickets en pause (hold) des groupes N1, N2 et CE, tous agents (module « Pauses à lever »)
// - { action: "liens_jira", tickets }   → bugs Jira liés côté Zendesk (module Incohérence Zendesk/Jira, supervision)
// - { action: "nonpris" }               → tickets non pris I'Car DMS, tous clients, N1/N2/CE (module Z-New)
// - { action: "meteo", groupes: [...] } → nombre de tickets non pris en charge de chaque groupe client grp_c (module Météo TCP)
//
// Demandes de priorisation (supabase/024_tdb_demandes_prio.sql, 22/12). Trois actions SANS connexion, pour le formulaire
// ouvert aux CSM / commerciaux (aucun compte) :
// - { action: "demande_ticket", ticket }    → état du ticket : existe, résolu, déjà pris (nom de l'agent), déjà prioritaire,
//                                             nom du client par son grp_c (23/12). Pas de sujet : la page est ouverte.
// - { action: "demande_envoyer", ... }      → contrôle (domaine de l'e-mail, ticket libre, limite par heure), enregistre la
//                                             demande : « en attente » sans e-mails, sinon « à confirmer » + e-mail (Resend)
// - { action: "demande_confirmer", jeton }  → le lien de l'e-mail : la demande passe « en attente » (visible dans Richard)
// Et pour la supervision seulement (23/12, module masqué aux N1 / N2) :
// - { action: "demandes", vue?: "en_attente"|"traitees" } → demandes, avec l'état actuel de chaque ticket
// La décision (accepter = tag ticket_challenge, supervision seulement) : action « demande_decider » de zendesk-affecter.
// E-mails : DÉSACTIVÉS par défaut (22/12, en attendant que l'informatique valide le domaine d'envoi chez Resend) : la demande
//   arrive directement « en attente » dans Richard et la décision n'est pas envoyée au demandeur. Secret DEMANDES_MODE = « mail »
//   pour le circuit complet (lien de confirmation, puis e-mail de décision) : sert aux essais avec l'adresse du compte Resend.
// Secrets propres aux demandes : DEMANDES_MODE ; RESEND_API_KEY ; DEMANDES_DOMAINES (domaines d'e-mail acceptés, séparés par des virgules) ;
//   DEMANDES_EXPEDITEUR (ex. « Support <support-noreply@domaine> », ou « onboarding@resend.dev » pour les essais) ;
//   DEMANDES_PAGE (adresse de la page du formulaire, pour le lien de confirmation).
// Aucun domaine ni adresse dans le code (dépôt public).
//
// Mêmes secrets que zendesk-verif (Edge Functions > Secrets, partagés par toutes les fonctions du projet) :
//   ZENDESK_SUBDOMAIN, ZENDESK_CLIENT_ID, ZENDESK_CLIENT_SECRET
// SUPABASE_URL et SUPABASE_ANON_KEY sont fournis automatiquement par Supabase.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cle-admin",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Quota de l'API Zendesk (tout le compte, par minute), lu dans les en-têtes de la dernière réponse Zendesk.
// Renvoyé dans « quota_api » de chaque réponse objet, pour l'afficher dans le tableau de bord (ajouté le 02/12).
let quotaApi: { limite: number; reste: number; maj: string } | null = null;
function noterQuota(r: Response) {
  const limite = Number(r.headers.get("x-rate-limit") ?? r.headers.get("ratelimit-limit"));
  const reste = Number(r.headers.get("x-rate-limit-remaining") ?? r.headers.get("ratelimit-remaining"));
  if (limite > 0 && reste >= 0) quotaApi = { limite, reste, maj: new Date().toISOString() };
}

function reply(body: unknown, status = 200) {
  if (quotaApi && body && typeof body === "object" && !Array.isArray(body)) body = { ...(body as Record<string, unknown>), quota_api: quotaApi };
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

// Seuls peuvent appeler la fonction :
// - un utilisateur connecté au programme (sa session Supabase est vérifiée) ;
// - un test depuis le tableau de bord, avec l'en-tête « x-cle-admin » = clé secrète du projet (sb_secret_… ou service_role).
// Renvoie l'appelant (e-mail et profil du tableau de bord : supervision, n1, n2), ou null s'il n'a pas accès.
// Profil lu avec la fonction SQL tdb_profil (supabase/017_tdb_profils.sql ; « n1 » si le compte n'a pas de profil).
// Tant que cette fonction SQL n'existe pas encore (avant la mise à jour 017), tout le monde garde les droits d'avant.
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
      // Compte connecté : il doit aussi être membre de l'application (table members, fonction is_member)
      const m = await fetch(url + "/rest/v1/rpc/is_member", { method: "POST", headers: h, body: "{}" });
      if (m.ok && (await m.json().catch(() => false)) === true) {
        const p = await fetch(url + "/rest/v1/rpc/tdb_profil", { method: "POST", headers: h, body: "{}" });
        const profil = p.ok ? String(await p.json().catch(() => "n1")) : p.status === 404 ? "supervision" : "n1";
        return { email: String(u.email || ""), profil: ["supervision", "n1", "n2"].includes(profil) ? profil : "n1" };
      }
    }
  }
  // Clé secrète : seule une clé d'administration peut lister les comptes (test depuis le tableau de bord : supervision)
  const key = (req.headers.get("x-cle-admin") || "").trim();
  if (!key) return null;
  const h: Record<string, string> = { apikey: key };
  if (key.startsWith("eyJ")) h.Authorization = "Bearer " + key; // ancienne clé service_role (JWT)
  const a = await fetch(url + "/auth/v1/admin/users?per_page=1", { headers: h });
  return a.ok ? { email: "", profil: "supervision" } : null;
}

// Zendesk limite le nombre de requêtes par minute : en cas de refus (429), on attend puis on réessaie (3 fois au plus)
async function zfetch(url: string, init: RequestInit): Promise<Response> {
  for (let i = 0; ; i++) {
    const r = await fetch(url, init);
    noterQuota(r);
    if (r.status !== 429 || i >= 3) return r;
    const wait = Math.min(Number(r.headers.get("Retry-After")) || 2 * (i + 1), 30);
    await new Promise((res) => setTimeout(res, wait * 1000));
  }
}

// ===================== Lecture Zendesk avec le droit « read » (même code que dans zendesk-verif) =====================
// Jeton OAuth « client credentials » limité à la lecture, gardé en mémoire tant que l’instance vit.
let lectureCached: { token: string; until: number } | null = null;
// Demande de jeton en cours : les lectures lancées en parallèle attendent la même au lieu d'en demander chacune une
let lectureEnCours: Promise<string> | null = null;
function lectureToken(base: string): Promise<string> {
  if (lectureCached && Date.now() < lectureCached.until) return Promise.resolve(lectureCached.token);
  if (!lectureEnCours) lectureEnCours = nouveauJeton(base).finally(() => { lectureEnCours = null; });
  return lectureEnCours;
}
async function nouveauJeton(base: string): Promise<string> {
  const r = await fetch(base + "/oauth/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: Deno.env.get("ZENDESK_CLIENT_ID"),
      client_secret: Deno.env.get("ZENDESK_CLIENT_SECRET"),
      scope: "read",
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw new Error("Jeton OAuth refusé par Zendesk (" + r.status + ") : " + (j.error_description || j.error || JSON.stringify(j)));
  }
  lectureCached = { token: j.access_token, until: Date.now() + (j.expires_in || 1800) * 1000 - 60_000 };
  return lectureCached.token;
}

async function lectureGet(base: string, path: string) {
  const r = await zfetch(base + path, { headers: { Authorization: "Bearer " + (await lectureToken(base)) } });
  if (r.status === 401) lectureCached = null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Zendesk " + r.status + " sur " + path.split("?")[0] + " : " + JSON.stringify(j));
  return j;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ erreur: "Méthode non autorisée" }, 405);
  const sub = Deno.env.get("ZENDESK_SUBDOMAIN");
  if (!sub || !Deno.env.get("ZENDESK_CLIENT_ID") || !Deno.env.get("ZENDESK_CLIENT_SECRET")) {
    return reply({ erreur: "Secrets Zendesk manquants (ZENDESK_SUBDOMAIN, ZENDESK_CLIENT_ID, ZENDESK_CLIENT_SECRET)" }, 500);
  }
  const base = "https://" + sub.replace(/\.zendesk\.com.*$/i, "") + ".zendesk.com";
  const body = await req.json().catch(() => ({}));
  // Formulaire de demande de priorisation : ouvert, sans connexion (contrôles dans chaque action)
  if (body.action === "demande_ticket" || body.action === "demande_envoyer" || body.action === "demande_confirmer") {
    if (dem_tropDAppels(req)) return reply({ erreur: "Trop de requêtes, réessayez dans une minute.", code: "limite" }, 429);
    try {
      if (body.action === "demande_ticket") return await actionDemandeTicket(base, body);
      if (body.action === "demande_envoyer") return await actionDemandeEnvoyer(base, body);
      return await actionDemandeConfirmer(body);
    } catch (e) {
      return reply({ erreur: String((e as Error).message || e) }, 502);
    }
  }
  const qui = await allowed(req);
  if (!qui) return reply({ erreur: "Non connecté" }, 401);
  const supervision = qui.profil === "supervision";
  // Profils N1 et N2 (017) : seulement SES tickets (son adresse e-mail de connexion), quel que soit l'agent demandé
  if (body.action === "agent") {
    if (!supervision && !qui.email) return reply({ erreur: "Compte sans adresse e-mail : tickets introuvables" }, 403);
    return await actionAgent(base, supervision ? body : { ...body, zendesk_id: "", email: qui.email });
  }
  // Module réservé à la supervision
  if ((body.action === "pauses" || body.action === "liens_jira" || body.action === "demandes") && !supervision) return reply({ erreur: "Réservé aux comptes supervision" }, 403);
  if (body.action === "liens_jira") return await actionLiensJira(base, body);
  if (body.action === "nonpris") return await actionNonPris(base, body);
  if (body.action === "meteo") return await actionMeteo(base, body);
  if (body.action === "statuts") return await actionStatuts(base);
  if (body.action === "client") return await actionClient(base, body);
  if (body.action === "prio") return await actionPrio(base, body);
  if (body.action === "apercu") return await actionApercu(base, body);
  if (body.action === "derniere") return await actionDerniere(base, body);
  if (body.action === "remise") return await actionRemise(base);
  if (body.action === "demandeurs") return await actionDemandeurs(base);
  if (body.action === "pauses") return await actionPauses(base);
  if (body.action === "demandes") return await actionDemandes(base, body);
  if (body.action) return reply({ erreur: "Action inconnue : " + body.action + " (agent, statuts, client, prio, apercu, derniere, remise, demandeurs, pauses, liens_jira, nonpris, meteo, demandes ; demande_decider est dans zendesk-affecter)" }, 400);

  // Test de connexion : compte Zendesk au nom duquel la fonction lit, et limites de l'API Zendesk
  // (en-têtes « x-rate-limit » = requêtes par minute du compte Zendesk, « …-remaining » = reste dans la minute en cours,
  // et en-têtes « ratelimit… » propres à certaines routes). Lus sur la réponse : un seul appel, aucun effet sur Zendesk.
  try {
    const r = await zfetch(base + "/api/v2/users/me.json", { headers: { Authorization: "Bearer " + (await lectureToken(base)) } });
    if (r.status === 401) lectureCached = null;
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error("Zendesk " + r.status + " sur /api/v2/users/me.json : " + JSON.stringify(j));
    const limites: Record<string, string> = {};
    r.headers.forEach((v, k) => { if (/rate-?limit|retry-after/i.test(k)) limites[k] = v; });
    return reply({ connexion: { ok: true, compte: j.user?.name, role: j.user?.role }, limites_zendesk: limites });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e) }, 502);
  }
});

// ===================== Action « agent » (tableau de bord support, support-dashboard-v2) =====================
// LECTURE SEULE, ne modifie rien dans Zendesk. Jeton « read ».
//
// { action: "agent", zendesk_id?: "123", email?: "x@y", jours?: 30, depuis?: "AAAA-MM-JJ", aujourdhui?: "AAAA-MM-JJ" }
//   → tickets non résolus de l'agent (nouveau, ouvert, en attente, en pause) et compteurs :
//     { agent: { nom, email, zendesk_id }, compteurs: { total, en_cours, attente_client, pause_rd, pause_autre,
//       resolus_periode, periode_jours, resolus_aujourdhui, aujourdhui }, tickets: [...] }
//     resolus_aujourdhui : tickets de l'agent résolus depuis le début de la journée (date « aujourdhui » envoyée par
//     la page, sinon date à Paris).
//     Chaque ticket : id, statut, etat (en_cours | attente_client | pause_rd = statut « On-hold R&D » | pause_autre), sujet,
//     apercu (250 premiers caractères de la description, pour la bulle au survol), organisation,
//     demandeur, groupe, categorie, produit, motif_pause, temps_passe_sec, cree_le, maj_le, age_jours, challenge,
//     statut_perso_id, statut_perso (statut personnalisé Zendesk, libellé vu par les agents ; vide s'il n'y en a pas).
//     Pas de lien : la page le reconstruit à partir de l'id (https://<instance>.zendesk.com/agent/tickets/<id>).
//     Les champs et les groupes Zendesk sont gardés en mémoire 10 minutes (ils changent rarement), et les lectures
//     indépendantes partent en parallèle, pour répondre plus vite et faire moins d'appels à Zendesk.
//
// Test depuis le tableau de bord : en-tête « x-cle-admin » = clé secrète du projet.

// Noms par défaut des groupes principaux (complétés par la liste des groupes Zendesk)
const tdb_GROUPES: Record<string, string> = {
  "360003100119": "FR - Assistance N1 - ICS",
  "360003100139": "FR - Assistance N2 - ICS",
  "26863683724828": "CE - Customer Support",
};
const tdb_CHAMP_CATEGORIE = 31251569;
const tdb_CHAMP_PRODUIT = 31252289;
const tdb_PAUSE_RD = "pause_dev"; // option « Awaiting the Development Department » du champ « On-hold reason » (sert à trouver ce champ)
// Statut personnalisé « On-hold R&D » (catégorie hold) : c'est lui qui définit la pause R&D (choix du 30/11).
// Identifiant relevé le 30/11 avec { action: "statuts" } ; le libellé sert de secours s'il change.
const tdb_STATUT_PAUSE_RD = "12971262361372";
const tdb_LIBELLE_PAUSE_RD = "on-hold r&d";
const tdb_JOUR = 24 * 3600 * 1000;
const tdb_MEMOIRE = 10 * 60 * 1000; // durée de conservation des champs et des groupes

// Mémoire tant que l'instance de la fonction vit (comme le jeton OAuth) ; on ne garde que les lectures complètes
let tdb_champsCache: { until: number; all: any[] } | null = null;
let tdb_groupesCache: { until: number; noms: Record<string, string> } | null = null;
let tdb_statutsCache: { until: number; liste: any[] } | null = null;

// Ordre des catégories de statut Zendesk
const tdb_CATEGORIES = ["new", "open", "pending", "hold", "solved"];

// Statuts de ticket personnalisés (chacun appartient à une catégorie : new, open, pending, hold, solved)
async function tdb_statutsPerso(base: string, warn: string[]) {
  if (tdb_statutsCache && Date.now() < tdb_statutsCache.until) return tdb_statutsCache.liste;
  try {
    const j = await lectureGet(base, "/api/v2/custom_statuses.json");
    const liste = (j.custom_statuses || []).map((s: any) => ({
      id: s.id,
      categorie: s.status_category,
      libelle: s.agent_label,
      libelle_client: s.end_user_label,
      actif: s.active !== false,
      par_defaut: !!s.default,
    })).sort((a: any, b: any) =>
      (tdb_CATEGORIES.indexOf(a.categorie) - tdb_CATEGORIES.indexOf(b.categorie)) ||
      String(a.libelle).localeCompare(String(b.libelle), "fr"));
    tdb_statutsCache = { until: Date.now() + tdb_MEMOIRE, liste };
    return liste;
  } catch (e) {
    warn.push("Statuts personnalisés non lus : " + String((e as Error).message || e));
    return [];
  }
}

// ===================== Action « statuts » : LECTURE SEULE =====================
// { action: "statuts" } → { statuts: [{ id, categorie, libelle, libelle_client, actif, par_defaut }],
//                           motifs_pause: [{ valeur, libelle }], champ_motif }
async function actionStatuts(base: string): Promise<Response> {
  const warn: string[] = [];
  const [statuts, champs] = await Promise.all([tdb_statutsPerso(base, warn), tdb_champs(base, warn)]);
  const motifs = champs.pause
    ? (champs.pause.custom_field_options || []).map((o: any) => ({ valeur: o.value, libelle: String(o.name).split("::").pop()!.trim() }))
    : [];
  return reply({
    statuts,
    motifs_pause: motifs,
    champ_motif: champs.pause ? champs.pause.title : null,
    avertissements: warn.length ? warn : undefined,
  });
}

const tdb_norm = (s: string) =>
  String(s || "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");

// Suite des pages d'une liste Zendesk (curseur « links.next » ou ancienne pagination « next_page »)
const tdb_suivante = (base: string, j: any): string | null =>
  j.meta?.has_more && j.links?.next ? j.links.next.replace(base, "") : j.next_page ? String(j.next_page).replace(base, "") : null;

// Champs utiles : Catégorie, Produit, motif de pause, temps passé (chacun facultatif)
async function tdb_champs(base: string, warn: string[]) {
  let all: any[] = [];
  if (tdb_champsCache && Date.now() < tdb_champsCache.until) {
    all = tdb_champsCache.all;
  } else {
    try {
      let next: string | null = "/api/v2/ticket_fields.json?page[size]=100";
      while (next) {
        const j = await lectureGet(base, next);
        all.push(...(j.ticket_fields || []));
        next = tdb_suivante(base, j);
      }
      tdb_champsCache = { until: Date.now() + tdb_MEMOIRE, all };
    } catch (e) {
      warn.push("Champs Zendesk non lus : " + String((e as Error).message || e));
    }
  }
  const titre = (f: any, t: string[]) => t.includes(tdb_norm(f.title)) || t.includes(tdb_norm(f.title_in_portal));
  const cats = all.filter((f) => titre(f, ["categorie", "category"]));
  const champs = {
    categorie: all.find((f) => f.id === tdb_CHAMP_CATEGORIE) ||
      cats.find((f) => (f.custom_field_options || []).some((o: any) =>
        ["atelier", "magasin", "comptabilite"].includes(tdb_norm(String(o.name).split("::").pop()!)))) || cats[0],
    produit: all.find((f) => f.id === tdb_CHAMP_PRODUIT) || all.find((f) => titre(f, ["produit", "product"])),
    pause: all.find((f) => (f.custom_field_options || []).some((o: any) => o.value === tdb_PAUSE_RD)),
    temps: all.find((f) => /total time spent|temps total passe/.test(tdb_norm(f.title))),
  };
  if (all.length) {
    const manquants = [!champs.categorie && "Catégorie", !champs.produit && "Produit",
      !champs.pause && "On-hold reason", !champs.temps && "Total time spent"].filter(Boolean);
    if (manquants.length) warn.push("Champs introuvables (colonnes laissées vides) : " + manquants.join(", ") + ".");
  }
  return champs;
}

const tdb_valeur = (t: any, f: any) => f ? (t.custom_fields || []).find((c: any) => c.id === f.id)?.value : undefined;
// Libellé affiché d'une liste déroulante (options imbriquées « A::B » → « B »)
function tdb_libelle(t: any, f: any): string {
  const v = tdb_valeur(t, f);
  if (v == null || v === "") return "";
  const opt = (f.custom_field_options || []).find((o: any) => o.value === v);
  return String(opt ? opt.name : v).split("::").pop()!.trim();
}

// Recherche Zendesk complète (1000 résultats au plus : limite de l'API)
async function tdb_recherche(base: string, query: string, warn: string[]) {
  const found: any[] = [];
  let next: string | null = "/api/v2/search.json?per_page=100&sort_by=created_at&sort_order=asc&query=" + encodeURIComponent(query);
  while (next && found.length < 1000) {
    const j = await lectureGet(base, next);
    found.push(...(j.results || []).filter((t: any) => t.result_type === "ticket" || t.subject !== undefined));
    next = j.next_page ? String(j.next_page).replace(base, "") : null;
  }
  if (found.length >= 1000) warn.push("Plus de 1000 tickets pour « " + query + " » : liste incomplète (limite de la recherche Zendesk).");
  return found;
}

async function tdb_noms(base: string, kind: "users" | "organizations", ids: number[], warn: string[]) {
  const out: Record<string, string> = {};
  const uniq = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 100) {
    try {
      const j = await lectureGet(base, "/api/v2/" + kind + "/show_many.json?ids=" + uniq.slice(i, i + 100).join(","));
      for (const x of j[kind] || []) out[String(x.id)] = x.name;
    } catch (e) {
      warn.push((kind === "users" ? "Demandeurs" : "Organisations") + " non lus : " + String((e as Error).message || e));
      break;
    }
  }
  return out;
}

async function tdb_nomsGroupes(base: string, warn: string[]) {
  if (tdb_groupesCache && Date.now() < tdb_groupesCache.until) return tdb_groupesCache.noms;
  const out: Record<string, string> = { ...tdb_GROUPES };
  try {
    let next: string | null = "/api/v2/groups.json?page[size]=100";
    while (next) {
      const j = await lectureGet(base, next);
      for (const g of j.groups || []) out[String(g.id)] = g.name;
      next = tdb_suivante(base, j);
    }
    tdb_groupesCache = { until: Date.now() + tdb_MEMOIRE, noms: out };
  } catch (e) {
    warn.push("Noms des groupes non lus : " + String((e as Error).message || e));
  }
  return out;
}

// Aperçu de la description (premier message du ticket) : espaces et retours à la ligne superflus retirés, 250 caractères au plus
const tdb_APERCU = 250;
// Entités HTML laissées dans le texte par Zendesk (&nbsp;, &amp;, &#39;…) : remplacées par le vrai caractère (02/12)
const tdb_ENTITES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", euro: "€" };
function tdb_texte(s: unknown): string {
  return String(s ?? "")
    .replace(/&#(\d+);?/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);?/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);?/gi, (m, n) => tdb_ENTITES[n.toLowerCase()] ?? m)
    .replace(/[\s ]+/g, " ").trim();
}
function tdb_apercu(s: unknown): string {
  const txt = tdb_texte(s);
  return txt.length > tdb_APERCU ? txt.slice(0, tdb_APERCU).replace(/\s+\S*$/, "") + "…" : txt;
}

// Champs communs d'un ticket pour le tableau de bord
function tdb_ticket(base: string, t: any, champs: any, users: Record<string, string>, orgs: Record<string, string>, groupes: Record<string, string>) {
  const cree = new Date(t.created_at).getTime();
  return {
    id: String(t.id),
    statut: t.status,
    sujet: t.subject || "",
    apercu: tdb_apercu(t.description),
    organisation: orgs[String(t.organization_id)] || "",
    demandeur: users[String(t.requester_id)] || "",
    groupe: groupes[String(t.group_id)] || (t.group_id ? String(t.group_id) : ""),
    categorie: champs.categorie ? tdb_libelle(t, champs.categorie) : "",
    produit: champs.produit ? tdb_libelle(t, champs.produit) : "",
    cree_le: t.created_at,
    maj_le: t.updated_at,
    age_jours: isNaN(cree) ? null : Math.floor((Date.now() - cree) / tdb_JOUR),
    challenge: (t.tags || []).includes("ticket_challenge"),
  };
}

async function actionAgent(base: string, body: any): Promise<Response> {
  const warn: string[] = [];
  const jours = Math.min(Math.max(Number(body.jours) || 30, 1), 365);
  try {
    // 1. L'agent : par identifiant Zendesk, sinon par e-mail
    const zid = String(body.zendesk_id ?? "").trim();
    const email = String(body.email ?? "").trim();
    let user: any = null;
    if (/^\d+$/.test(zid)) {
      user = (await lectureGet(base, "/api/v2/users/" + zid + ".json")).user;
    } else if (email) {
      const j = await lectureGet(base, "/api/v2/users/search.json?query=" + encodeURIComponent("email:" + email));
      user = (j.users || []).find((u: any) => tdb_norm(u.email) === tdb_norm(email)) || null;
    } else {
      return reply({ erreur: "Indiquer zendesk_id ou email." }, 400);
    }
    if (!user) return reply({ erreur: "Agent introuvable dans Zendesk : " + (zid || email) }, 404);

    const qui = user.email ? String(user.email).toLowerCase() : String(user.id);
    // Début de la période des résolus : date « depuis » envoyée par la page (ex. lundi de la semaine, 03/12), sinon N jours
    const depuisPage = /^\d{4}-\d{2}-\d{2}$/.test(String(body.depuis || "")) ? String(body.depuis) : "";
    const depuis = depuisPage || new Date(Date.now() - jours * tdb_JOUR).toISOString().slice(0, 10);
    // Date du jour : celle envoyée par la page (heure locale de l'agent), sinon la date à Paris (le serveur est en UTC)
    const aujourdhui = /^\d{4}-\d{2}-\d{2}$/.test(String(body.aujourdhui || "")) ? String(body.aujourdhui)
      : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
    const compter = (q: string, quoi: string) =>
      lectureGet(base, "/api/v2/search/count.json?query=" + encodeURIComponent(q))
        .then((j: any) => typeof j.count === "number" ? j.count as number : null)
        .catch((e: unknown) => { warn.push(quoi + " non comptés : " + String((e as Error).message || e)); return null; });

    // 2. En parallèle : ses tickets non résolus (nouveau, ouvert, en attente, en pause), le nombre de résolus
    //    sur la période, les champs et les groupes (ces deux derniers souvent déjà en mémoire)
    const [found, resolus, resolusAujourdhui, champs, groupes, statutsPerso] = await Promise.all([
      tdb_recherche(base, "type:ticket assignee:" + qui + " status<solved", warn),
      compter("type:ticket assignee:" + qui + " solved>=" + depuis, "Résolus"),
      compter("type:ticket assignee:" + qui + " solved>=" + aujourdhui, "Résolus du jour"),
      tdb_champs(base, warn),
      tdb_nomsGroupes(base, warn),
      tdb_statutsPerso(base, warn),
    ]);
    const libelleStatut: Record<string, string> = {};
    for (const s of statutsPerso) libelleStatut[String(s.id)] = s.libelle;
    // Double contrôle sur l'assigné
    const tickets = found.filter((t) => t.assignee_id === user.id && ["new", "open", "pending", "hold"].includes(t.status));

    // 3. En parallèle : noms des demandeurs et des organisations de ces tickets seulement
    const [users, orgs] = await Promise.all([
      tdb_noms(base, "users", tickets.map((t) => t.requester_id), warn),
      tdb_noms(base, "organizations", tickets.map((t) => t.organization_id), warn),
    ]);

    const etat = (t: any) =>
      t.status === "pending" ? "attente_client"
      : t.status === "hold" ? (String(t.custom_status_id) === tdb_STATUT_PAUSE_RD ||
          tdb_norm(libelleStatut[String(t.custom_status_id)]) === tdb_LIBELLE_PAUSE_RD ? "pause_rd" : "pause_autre")
      : "en_cours";
    const liste = tickets.map((t) => {
      const temps = Number(tdb_valeur(t, champs.temps));
      return {
        ...tdb_ticket(base, t, champs, users, orgs, groupes),
        etat: etat(t),
        motif_pause: t.status === "hold" && champs.pause ? tdb_libelle(t, champs.pause) : "",
        temps_passe_sec: isFinite(temps) && temps > 0 ? temps : null,
        statut_perso_id: t.custom_status_id ?? null,
        statut_perso: t.custom_status_id != null ? libelleStatut[String(t.custom_status_id)] || "" : "",
      };
    }).sort((a, b) => String(a.cree_le).localeCompare(String(b.cree_le)));
    const nb = (e: string) => liste.filter((t) => t.etat === e).length;

    return reply({
      agent: { nom: user.name, email: user.email, zendesk_id: user.id, actif: user.active !== false && !user.suspended },
      compteurs: {
        total: liste.length,
        en_cours: nb("en_cours"),
        attente_client: nb("attente_client"),
        pause_rd: nb("pause_rd"),
        pause_autre: nb("pause_autre"),
        resolus_periode: resolus,
        periode_jours: jours,
        periode_depuis: depuisPage || undefined,
        resolus_aujourdhui: resolusAujourdhui,
        aujourdhui,
      },
      tickets: liste,
      avertissements: warn.length ? warn : undefined,
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined }, 502);
  }
}

// ===================== Action « client » (module Z-TCP du tableau de bord) : LECTURE SEULE =====================
// { action: "client", groupe: "grp_c123456" }
//   → tickets SANS AGENT, statut New ou Open, dans les groupes N1, N2 et CE, des organisations du groupe client.
//   Les tickets ne portent pas tous le tag grp_c (vérifié le 30/11 sur un client de 100 organisations) : on prend donc
//     1. la liste réduite de TOUS les tickets sans agent, New ou Open, des groupes N1, N2 et CE ([numéro, organisation,
//        groupe, statut], sans contenu client), lue au plus une fois par minute pour toute l'équipe (table Supabase
//        tdb_memoire, voir tdb_nonPris) ; on y garde les numéros des tickets dont l'organisation porte le tag du groupe
//        client, puis on lit leurs détails dans Zendesk (100 tickets par requête) ;
//     2. plus ceux qui portent le tag eux-mêmes (une recherche), fusionnés sans doublon.
//   La liste complète n'est jamais renvoyée ni affichée : elle sert seulement à trouver les tickets du client choisi.
//   { groupe, nom_client, organisations: [{ id, nom }], sources: { par_tag, par_organisation, total },
//     liste_non_pris: { source: memoire | table | zendesk, age_s }, tickets: [...] }
//   Chaque ticket : mêmes champs que l'action « agent » (id, statut, sujet, apercu, organisation, demandeur, groupe,
//   categorie, produit, cree_le, maj_le, age_jours, challenge, statut_perso_id, statut_perso).
const tdb_MEMOIRE_NONPRIS = 60 * 1000;
// [numéro, organisation, groupe, statut, demandeur] : que des identifiants, aucun contenu client. Demandeur ajouté le 02/12
// (module Remise) ; la clé de la table passe à « non_pris2 » pour ne pas relire une ancienne liste sans demandeur.
// Tags grp_c du ticket ajoutés le 10/12 (module Météo TCP, tous les clients) : clé « non_pris3 ».
type tdb_Court = [number, number | null, number | null, string, (number | null)?, (string[] | null)?];
const tdb_CLE_NONPRIS = "non_pris3";
const tdb_tagsClient = (tags: unknown): string[] => (Array.isArray(tags) ? tags : []).map(String).filter((x) => /^grp_c\d+$/.test(x));
type tdb_ListeNonPris = { liste: tdb_Court[]; source: "memoire" | "table" | "zendesk"; maj: number };
let tdb_nonPrisCache: { maj: number; liste: tdb_Court[] } | null = null;
let tdb_nonPrisEnCours: Promise<tdb_ListeNonPris> | null = null;

// ----- Table Supabase public.tdb_memoire (cle, maj, valeur) : lectures Zendesk partagées par toute l'équipe -----
// Même accès que prio_dates : RLS sans règle, seule la clé de service de la fonction passe.
async function tdb_lireMemoire(cle: string): Promise<{ maj: number; valeur: any } | null> {
  const h = tdb_entetesBase();
  if (!h) throw new Error("clé de service Supabase absente");
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/tdb_memoire?select=maj,valeur&cle=eq." + encodeURIComponent(cle), { headers: h });
  if (!r.ok) throw new Error("table tdb_memoire : " + r.status + " " + (await r.text()).slice(0, 200));
  const lignes = await r.json();
  return lignes.length ? { maj: Date.parse(lignes[0].maj), valeur: lignes[0].valeur } : null;
}
async function tdb_ecrireMemoire(cle: string, valeur: unknown, maj: number) {
  const h = tdb_entetesBase();
  if (!h) throw new Error("clé de service Supabase absente");
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/tdb_memoire?on_conflict=cle", {
    method: "POST", headers: { ...h, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify([{ cle, maj: new Date(maj).toISOString(), valeur }]),
  });
  if (!r.ok) throw new Error("table tdb_memoire : " + r.status + " " + (await r.text()).slice(0, 200));
}

// Liste réduite des tickets sans agent, New ou Open, des groupes N1, N2 et CE, de moins d'une minute, prise dans
// 1. la mémoire de l'instance, 2. la table tdb_memoire (commune à toute l'équipe), 3. sinon Zendesk (6 recherches :
// groupe × statut, pour rester sous la limite de 1000 résultats par recherche), puis enregistrée dans la table.
// Rien ne tourne en arrière-plan : la liste n'est relue que quand quelqu'un ouvre Z-TCP et qu'elle a plus d'une minute.
// Si la table n'existe pas, la fonction marche quand même (lecture Zendesk à chaque fois) et le signale.
function tdb_nonPris(base: string, warn: string[]): Promise<tdb_ListeNonPris> {
  if (tdb_nonPrisCache && Date.now() - tdb_nonPrisCache.maj < tdb_MEMOIRE_NONPRIS) {
    return Promise.resolve({ liste: tdb_nonPrisCache.liste, source: "memoire", maj: tdb_nonPrisCache.maj });
  }
  if (!tdb_nonPrisEnCours) {
    tdb_nonPrisEnCours = (async (): Promise<tdb_ListeNonPris> => {
      let tableOk = true;
      try {
        const m = await tdb_lireMemoire(tdb_CLE_NONPRIS);
        if (m && Array.isArray(m.valeur) && Date.now() - m.maj < tdb_MEMOIRE_NONPRIS) {
          tdb_nonPrisCache = { maj: m.maj, liste: m.valeur };
          return { liste: m.valeur, source: "table", maj: m.maj };
        }
      } catch (e) {
        tableOk = false;
        warn.push("Mémoire partagée non lue (" + String((e as Error).message || e) +
          ") : liste relue dans Zendesk. Créer la table tdb_memoire (supabase/012_tdb_memoire.sql).");
      }
      const lots = await Promise.all(Object.keys(tdb_GROUPES).flatMap((g) => ["new", "open"].map((s) =>
        tdb_recherche(base, "type:ticket assignee:none status:" + s + " group:" + g, warn))));
      const liste: tdb_Court[] = lots.flat().map((t) => {
        const tags = tdb_tagsClient(t.tags);
        return [t.id, t.organization_id ?? null, t.group_id ?? null, t.status, t.requester_id ?? null, tags.length ? tags : null];
      });
      const maj = Date.now();
      tdb_nonPrisCache = { maj, liste };
      if (tableOk) {
        try { await tdb_ecrireMemoire(tdb_CLE_NONPRIS, liste, maj); }
        catch (e) { warn.push("Liste non enregistrée dans la mémoire partagée : " + String((e as Error).message || e)); }
      }
      return { liste, source: "zendesk", maj };
    })().finally(() => { tdb_nonPrisEnCours = null; });
  }
  return tdb_nonPrisEnCours;
}

// Détails de tickets à partir de leurs numéros (100 par requête) ; les tickets supprimés sont simplement absents
async function tdb_ticketsParIds(base: string, ids: string[], warn: string[]) {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    try {
      const j = await lectureGet(base, "/api/v2/tickets/show_many.json?ids=" + ids.slice(i, i + 100).join(","));
      out.push(...(j.tickets || []));
    } catch (e) {
      warn.push("Tickets non lus : " + String((e as Error).message || e));
      break;
    }
  }
  return out;
}

// Toutes les organisations qui portent un tag (toutes les pages de la recherche)
async function tdb_orgsDuTag(base: string, code: string, warn: string[]) {
  const orgs: any[] = [];
  let next: string | null = "/api/v2/search.json?per_page=100&query=" + encodeURIComponent("type:organization tags:" + code);
  while (next && orgs.length < 1000) {
    const j = await lectureGet(base, next);
    orgs.push(...(j.results || []).filter((o: any) => o.result_type === "organization" || o.name !== undefined));
    next = j.next_page ? String(j.next_page).replace(base, "") : null;
  }
  if (orgs.length >= 1000) warn.push("Plus de 1000 organisations pour " + code + " : liste incomplète (limite de la recherche Zendesk).");
  return orgs;
}

// Nom affiché d'un groupe client : l'organisation qui porte son numéro (grp_c123456 → « … (C123456) »),
// sinon celle qui contient « HOLDING », sinon la première ; sans « - HOLDING » ni le numéro (même règle que zendesk-verif)
function tdb_nomClient(code: string, noms: string[]): string {
  const num = code.replace(/^grp_c/i, "");
  const pick = noms.find((m) => new RegExp("\\(C?" + num + "\\)", "i").test(m)) ||
    noms.find((m) => /holding/i.test(m)) || noms[0] || code;
  return pick.replace(/\s*\((C?\d+)\)\s*$/i, "").replace(/\s*-\s*holding\b/i, "").replace(/\s+/g, " ").trim() || code;
}

async function actionClient(base: string, body: any): Promise<Response> {
  const warn: string[] = [];
  const code = String(body.groupe ?? "").trim().toLowerCase();
  if (!/^grp_c\d+$/.test(code)) return reply({ erreur: "Code de groupe client invalide : « " + (body.groupe ?? "") + " » (attendu : grp_c suivi de chiffres)" }, 400);
  try {
    // En parallèle : tickets portant le tag, organisations du groupe, liste réduite des tickets non pris en charge
    // (souvent déjà en mémoire ou dans la table), champs, groupes et statuts
    const [parTag, orgsBrutes, nonPris, champs, groupes, statutsPerso] = await Promise.all([
      tdb_recherche(base, "type:ticket tags:" + code + " assignee:none status<pending", warn),
      tdb_orgsDuTag(base, code, warn),
      tdb_nonPris(base, warn),
      tdb_champs(base, warn),
      tdb_nomsGroupes(base, warn),
      tdb_statutsPerso(base, warn),
    ]);
    const orgs = orgsBrutes.map((o: any) => ({ id: o.id, nom: String(o.name) }))
      .sort((a: any, b: any) => a.nom.localeCompare(b.nom, "fr"));
    if (!orgs.length) warn.push("Aucune organisation Zendesk ne porte le tag " + code + ".");

    // Numéros des tickets non pris en charge dont l'organisation fait partie du groupe client, puis lecture des détails
    // de ceux que la recherche par tag n'a pas déjà ramenés
    const idsOrgs = new Set(orgs.map((o: any) => String(o.id)));
    const idsParOrg = new Set(nonPris.liste.filter((c) => c[1] != null && idsOrgs.has(String(c[1]))).map((c) => String(c[0])));
    const dejaLus = new Set(parTag.map((t) => String(t.id)));
    const parOrgLus = await tdb_ticketsParIds(base, [...idsParOrg].filter((id) => !dejaLus.has(id)), warn);

    // Fusion sans doublon, puis double contrôle sur les données à jour : sans agent, New ou Open, groupes N1, N2 ou CE
    const parId = new Map<string, any>();
    for (const t of [...parTag, ...parOrgLus]) parId.set(String(t.id), t);
    const tickets = [...parId.values()].filter((t) =>
      !t.assignee_id && ["new", "open"].includes(t.status) && String(t.group_id) in tdb_GROUPES);

    const libelleStatut: Record<string, string> = {};
    for (const s of statutsPerso) libelleStatut[String(s.id)] = s.libelle;
    const nomsOrgs: Record<string, string> = {};
    for (const o of orgs) nomsOrgs[String(o.id)] = o.nom;
    const manquantes = tickets.map((t) => t.organization_id).filter((id) => id && !(String(id) in nomsOrgs));
    const [users, autresOrgs] = await Promise.all([
      tdb_noms(base, "users", tickets.map((t) => t.requester_id), warn),
      tdb_noms(base, "organizations", manquantes, warn),
    ]);

    const liste = tickets.map((t) => ({
      ...tdb_ticket(base, t, champs, users, { ...nomsOrgs, ...autresOrgs }, groupes),
      statut_perso_id: t.custom_status_id ?? null,
      statut_perso: t.custom_status_id != null ? libelleStatut[String(t.custom_status_id)] || "" : "",
    })).sort((a, b) => String(a.cree_le).localeCompare(String(b.cree_le)));

    // Nombre de tickets retenus trouvés par chaque méthode (un ticket peut être trouvé par les deux)
    const retenus = new Set(tickets.map((t) => String(t.id)));
    const nbRetenus = (ids: Iterable<string>) => [...ids].filter((id) => retenus.has(id)).length;
    return reply({
      groupe: code,
      nom_client: tdb_nomClient(code, orgs.map((o: any) => o.nom)),
      organisations: orgs,
      sources: { par_tag: nbRetenus(dejaLus), par_organisation: nbRetenus(idsParOrg), total: liste.length },
      liste_non_pris: { source: nonPris.source, age_s: Math.round((Date.now() - nonPris.maj) / 1000) },
      tickets: liste,
      avertissements: warn.length ? warn : undefined,
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined }, 502);
  }
}

// ===================== Action « prio » (module Z-Prio du tableau de bord) : LECTURE SEULE =====================
// { action: "prio" }
//   → tickets challenge (tag ticket_challenge) SANS AGENT, New ou Open, groupes N1, N2 et CE, trouvés par une recherche
//     directe sur le tag (quelques tickets : une ou deux requêtes), avec pour chacun :
//     prio_depuis = date de l'ajout du tag ticket_challenge, lue dans l'historique du ticket (audits) :
//     la dernière fois que le tag a été ajouté (à la création ou plus tard).
//   Cette date ne change pas : elle est cherchée 1. dans la mémoire de la fonction (30 min), 2. dans la table Supabase
//   public.prio_dates (ticket_id, prio_depuis), 3. sinon dans l'historique Zendesk, puis enregistrée dans la table.
//   Chaque historique n'est donc lu qu'une fois. Si la table n'existe pas ou n'est pas accessible, la fonction marche
//   quand même (mémoire seulement) et le signale dans les avertissements.
//   Limite assumée : si un ticket perd le tag puis le retrouve, la table garde la première date.
//   Seuls les tickets mis en prioritaire depuis MOINS DE 24 H sont renvoyés (choix du 01/12 : pour les autres, Zendesk).
//   { tickets: [... mêmes champs que « client » + prio_depuis ], total_prio (tous les prioritaires sans agent),
//     sans_date (date introuvable, non renvoyés), sources_dates: { memoire, table, historique } }
const tdb_TAG_PRIO = "ticket_challenge";
const tdb_MEMOIRE_PRIO = 30 * 60 * 1000;
const tdb_MAX_HISTORIQUES = 150; // historiques lus au plus par appel (les autres : date inconnue)
const tdb_prioCache = new Map<string, { until: number; date: string | null }>();

// ----- Table Supabase public.prio_dates (ticket_id bigint, prio_depuis timestamptz), lue et écrite par cette fonction seule -----
// Clé de service fournie automatiquement par Supabase aux fonctions (personne n'a à la saisir). La table a la RLS activée
// sans aucune règle : ni le site ni les comptes utilisateurs n'y ont accès, seule cette clé passe.
function tdb_entetesBase(): Record<string, string> | null {
  const cle = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  return cle ? { apikey: cle, Authorization: "Bearer " + cle, "Content-Type": "application/json" } : null;
}
async function tdb_lireDatesPrio(ids: string[]): Promise<Record<string, string>> {
  const h = tdb_entetesBase();
  if (!h) throw new Error("clé de service Supabase absente");
  const out: Record<string, string> = {};
  for (let i = 0; i < ids.length; i += 100) {
    const r = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/prio_dates?select=ticket_id,prio_depuis&ticket_id=in.(" +
      ids.slice(i, i + 100).join(",") + ")", { headers: h });
    if (!r.ok) throw new Error("table prio_dates : " + r.status + " " + (await r.text()).slice(0, 200));
    for (const x of await r.json()) out[String(x.ticket_id)] = x.prio_depuis;
  }
  return out;
}
async function tdb_ecrireDatesPrio(lignes: { ticket_id: number; prio_depuis: string }[]) {
  const h = tdb_entetesBase();
  if (!h || !lignes.length) return;
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/prio_dates?on_conflict=ticket_id", {
    method: "POST", headers: { ...h, Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(lignes),
  });
  if (!r.ok) throw new Error("table prio_dates : " + r.status + " " + (await r.text()).slice(0, 200));
}

const tdb_aLeTag = (v: unknown) => (Array.isArray(v) ? v : String(v ?? "").split(/\s+/)).includes(tdb_TAG_PRIO);

// Date de la dernière mise en prioritaire d'un ticket : dernier événement de son historique où le tag apparaît
// (création avec le tag, ou modification des tags qui l'ajoute)
async function tdb_datePrio(base: string, id: string): Promise<string | null> {
  let date: string | null = null, next: string | null = "/api/v2/tickets/" + id + "/audits.json?page[size]=100", pages = 0;
  while (next && pages++ < 10) {
    const j = await lectureGet(base, next);
    for (const a of j.audits || []) {
      for (const ev of a.events || []) {
        if (ev.field_name !== "tags") continue;
        const avant = ev.type === "Create" ? false : tdb_aLeTag(ev.previous_value);
        if (tdb_aLeTag(ev.value) && !avant) date = a.created_at; // ajout du tag (on garde le plus récent)
      }
    }
    next = tdb_suivante(base, j);
  }
  tdb_prioCache.set(id, { until: Date.now() + tdb_MEMOIRE_PRIO, date });
  return date;
}

// Deux vues (02/12) : { action: "prio", vue: "24h" } (par défaut) ou { vue: "tous" } (bouton « Tous » du module).
//   - 24h : la recherche ne porte que sur les tickets modifiés depuis 25 h (ajouter le tag modifie le ticket) : seuls
//     ceux-là ont besoin d'une date ; le reste des prioritaires n'est pas lu.
//   - tous : tous les tickets prioritaires sans agent, avec leur date quand elle est connue (sinon prio_depuis = null).
//   Réponse partagée par toute l'équipe pendant 2 minutes (mémoire de l'instance puis table public.tdb_listes,
//   supabase/014_tdb_contenu.sql) : dans ce délai, aucune requête Zendesk. Sans la table : mémoire de l'instance seule.
const tdb_FRAIS_PRIO = 2 * 60 * 1000;
const tdb_prioListes = new Map<string, { maj: number; corps: any }>();
async function tdb_lireListe(cle: string): Promise<{ maj: number; corps: any } | null> {
  const h = tdb_entetesBase();
  if (!h) return null;
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/tdb_listes?select=maj,valeur&cle=eq." + encodeURIComponent(cle), { headers: h });
  if (!r.ok) return null;
  const l = (await r.json())[0];
  return l ? { maj: Date.parse(l.maj), corps: l.valeur } : null;
}
async function tdb_ecrireListe(cle: string, corps: unknown, maj: number) {
  const h = tdb_entetesBase();
  if (!h) return;
  await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/tdb_listes?on_conflict=cle", {
    method: "POST", headers: { ...h, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify([{ cle, maj: new Date(maj).toISOString(), valeur: corps }]),
  });
}
async function actionPrio(base: string, body: any): Promise<Response> {
  const vue = body.vue === "tous" ? "tous" : "24h", cle = "prio:" + vue;
  // 1. Mémoire de l'instance, 2. table partagée : réponse de moins de 2 minutes
  const m = tdb_prioListes.get(cle);
  if (m && Date.now() - m.maj < tdb_FRAIS_PRIO) return reply({ ...m.corps, source: "memoire", age_s: Math.round((Date.now() - m.maj) / 1000) });
  try {
    const t = await tdb_lireListe(cle);
    if (t && Date.now() - t.maj < tdb_FRAIS_PRIO) {
      tdb_prioListes.set(cle, t);
      return reply({ ...t.corps, source: "table", age_s: Math.round((Date.now() - t.maj) / 1000) });
    }
  } catch (_e) { /* table absente : lecture Zendesk */ }
  const rep = await tdb_prioZendesk(base, vue);
  if (rep.ok) {
    const maj = Date.now();
    tdb_prioListes.set(cle, { maj, corps: rep.corps });
    try { await tdb_ecrireListe(cle, rep.corps, maj); } catch (_e) { /* sans table : mémoire seule */ }
  }
  return reply({ ...rep.corps, source: "zendesk", age_s: 0 }, rep.ok ? 200 : 502);
}

async function tdb_prioZendesk(base: string, vue: "24h" | "tous"): Promise<{ ok: boolean; corps: any }> {
  const warn: string[] = [];
  try {
    // Recherche directe des tickets challenge sans agent, New ou Open (status<pending), puis contrôle du groupe ;
    // vue 24h : seulement ceux modifiés depuis 25 h (marge d'une heure)
    const [trouves, champs, groupes, statutsPerso] = await Promise.all([
      tdb_recherche(base, "type:ticket tags:" + tdb_TAG_PRIO + " assignee:none status<pending" + (vue === "24h" ? " updated>25hours" : ""), warn),
      tdb_champs(base, warn), tdb_nomsGroupes(base, warn), tdb_statutsPerso(base, warn),
    ]);
    const tickets = trouves.filter((t) => (t.tags || []).includes(tdb_TAG_PRIO) &&
      !t.assignee_id && ["new", "open"].includes(t.status) && String(t.group_id) in tdb_GROUPES);

    // Dates de mise en prioritaire : 1. mémoire, 2. table prio_dates, 3. historique Zendesk (puis enregistrée)
    const dates: Record<string, string | null> = {};
    const sources = { memoire: 0, table: 0, historique: 0 };
    let manquants: string[] = [];
    for (const t of tickets) {
      const id = String(t.id), c = tdb_prioCache.get(id);
      if (c && Date.now() < c.until && c.date) { dates[id] = c.date; sources.memoire++; } else manquants.push(id);
    }
    if (manquants.length) {
      try {
        const lus = await tdb_lireDatesPrio(manquants);
        for (const [id, d] of Object.entries(lus)) {
          dates[id] = d; sources.table++;
          tdb_prioCache.set(id, { until: Date.now() + tdb_MEMOIRE_PRIO, date: d });
        }
        manquants = manquants.filter((id) => !(id in lus));
      } catch (e) {
        warn.push("Dates de mise en prioritaire non lues dans Supabase (" + String((e as Error).message || e) +
          ") : historiques Zendesk relus. Créer la table prio_dates (voir CLAUDE.md).");
      }
    }
    // Historiques : 5 à la fois, plafonnés ; un échec laisse la date inconnue (et sera retenté au prochain appel)
    const aLire = manquants.slice(0, tdb_MAX_HISTORIQUES);
    if (manquants.length > tdb_MAX_HISTORIQUES) warn.push("Plus de " + tdb_MAX_HISTORIQUES + " historiques à lire : les autres le seront au prochain chargement.");
    let echecs = 0;
    const nouvelles: { ticket_id: number; prio_depuis: string }[] = [];
    for (let i = 0; i < aLire.length; i += 5) {
      await Promise.all(aLire.slice(i, i + 5).map(async (id) => {
        try {
          const d = await tdb_datePrio(base, id);
          dates[id] = d; sources.historique++;
          tdb_prioCache.set(id, { until: Date.now() + tdb_MEMOIRE_PRIO, date: d });
          if (d) nouvelles.push({ ticket_id: Number(id), prio_depuis: d });
        } catch (_e) { echecs++; dates[id] = null; }
      }));
    }
    if (echecs) warn.push("Historique non lu pour " + echecs + " ticket(s) : date de mise en prioritaire inconnue.");
    try { await tdb_ecrireDatesPrio(nouvelles); }
    catch (e) { warn.push("Dates non enregistrées dans Supabase : " + String((e as Error).message || e)); }

    // Vue 24h : seuls les tickets mis en prioritaire depuis moins de 24 h (une date inconnue n'est pas renvoyée).
    // Vue tous : tous, avec leur date si elle est connue.
    const limite = Date.now() - tdb_JOUR;
    const recents = vue === "tous" ? tickets
      : tickets.filter((t) => { const d = dates[String(t.id)]; return !!d && Date.parse(d) >= limite; });
    const sansDate = tickets.filter((t) => !dates[String(t.id)]).length;

    const libelleStatut: Record<string, string> = {};
    for (const s of statutsPerso) libelleStatut[String(s.id)] = s.libelle;
    const [users, orgs] = await Promise.all([
      tdb_noms(base, "users", recents.map((t) => t.requester_id), warn),
      tdb_noms(base, "organizations", recents.map((t) => t.organization_id), warn),
    ]);
    const liste = recents.map((t) => ({
      ...tdb_ticket(base, t, champs, users, orgs, groupes),
      statut_perso_id: t.custom_status_id ?? null,
      statut_perso: t.custom_status_id != null ? libelleStatut[String(t.custom_status_id)] || "" : "",
      prio_depuis: dates[String(t.id)] ?? null,
    })).sort((a, b) => String(b.prio_depuis || "").localeCompare(String(a.prio_depuis || "")));
    return { ok: true, corps: {
      vue,
      tickets: liste,
      // Vue tous : nombre total de prioritaires sans agent. Vue 24h : seulement ceux modifiés depuis 25 h (non affiché)
      total_prio: vue === "tous" ? tickets.length : undefined,
      sans_date: sansDate || undefined,
      sources_dates: sources,
      avertissements: warn.length ? warn : undefined,
    } };
  } catch (e) {
    return { ok: false, corps: { vue, erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined } };
  }
}

// ===================== Action « apercu » (application d'affectation, onglet Tickets) : LECTURE SEULE =====================
// { action: "apercu", ids: ["1305530", ...] }   (300 numéros au plus par appel)
//   → { apercus: { "1305530": "Bonjour, …" } } : 250 premiers caractères de la description (premier message du ticket).
//   Lus dans Zendesk par lots de 100 (une requête par lot). Les tickets introuvables (supprimés, numéro erroné) sont
//   absents de la réponse. Rien n'est enregistré dans Supabase : la page garde les aperçus en mémoire tant qu'elle est ouverte.
const tdb_MAX_APERCUS = 300;
async function actionApercu(base: string, body: any): Promise<Response> {
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [])
    .map((x: unknown) => String(x ?? "").trim()).filter((x: string) => /^\d+$/.test(x)))] as string[];
  if (!ids.length) return reply({ erreur: "Indiquer ids : liste de numéros de ticket Zendesk." }, 400);
  if (ids.length > tdb_MAX_APERCUS) return reply({ erreur: "Trop de tickets : " + tdb_MAX_APERCUS + " au plus par appel." }, 400);
  const warn: string[] = [];
  const tickets = await tdb_ticketsParIds(base, ids, warn);
  const apercus: Record<string, string> = {};
  for (const t of tickets) apercus[String(t.id)] = tdb_apercu(t.description);
  return reply({ apercus, avertissements: warn.length ? warn : undefined });
}

// ===================== Action « derniere » (tableau de bord, bulle au survol) : LECTURE SEULE =====================
// { action: "derniere", id: "1305530" }
//   → { id, derniere: { auteur, role, publique, le, texte } | null }
//   Dernier commentaire du ticket (réponse publique ou note interne) : une seule requête Zendesk (commentaires du ticket,
//   le plus récent d'abord, 1 par page, auteur joint). Appelée seulement au survol d'un ticket ; le tableau de bord garde
//   la réponse tant que le ticket ne change pas (ajouté le 02/12).
//   role : « client » (demandeur ou autre utilisateur final), « agent » (agent ou admin), « système » sinon.
//   Partage (02/12) : avec { partage: true, maj_le: "<date de mise à jour du ticket>" } (modules TCP et Prio, que toute
//   l'équipe regarde), la réponse est d'abord cherchée dans la table public.tdb_bulles (supabase/014_tdb_contenu.sql) :
//   si elle a été lue pour la même date de mise à jour, aucune requête Zendesk. Sinon elle est lue puis enregistrée.
//   Lignes de plus de 7 jours effacées de temps en temps à l'écriture. Sans la table : lecture Zendesk à chaque fois.
const tdb_DERNIERE = 400; // caractères au plus
const tdb_BULLES_JOURS = 7;
async function tdb_lireBulle(id: string, maj: string): Promise<{ trouve: boolean; derniere?: unknown }> {
  const h = tdb_entetesBase();
  if (!h) return { trouve: false };
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/tdb_bulles?select=maj_le,derniere&ticket_id=eq." + id, { headers: h });
  if (!r.ok) return { trouve: false };
  const l = (await r.json())[0];
  return l && Date.parse(l.maj_le) === Date.parse(maj) ? { trouve: true, derniere: l.derniere } : { trouve: false };
}
async function tdb_ecrireBulle(id: string, maj: string, derniere: unknown) {
  const h = tdb_entetesBase();
  if (!h) return;
  const url = Deno.env.get("SUPABASE_URL") + "/rest/v1/tdb_bulles";
  await fetch(url + "?on_conflict=ticket_id", {
    method: "POST", headers: { ...h, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify([{ ticket_id: Number(id), maj_le: maj, derniere, lu_le: new Date().toISOString() }]),
  });
  // Ménage, une fois sur 20 : lignes lues il y a plus de 7 jours
  if (Math.random() < 0.05) {
    await fetch(url + "?lu_le=lt." + encodeURIComponent(new Date(Date.now() - tdb_BULLES_JOURS * tdb_JOUR).toISOString()),
      { method: "DELETE", headers: { ...h, Prefer: "return=minimal" } });
  }
}
async function actionDerniere(base: string, body: any): Promise<Response> {
  const id = String(body.id ?? "").trim();
  if (!/^\d+$/.test(id)) return reply({ erreur: "Indiquer id : numéro de ticket Zendesk." }, 400);
  const maj = String(body.maj_le ?? "");
  const partage = body.partage === true && !isNaN(Date.parse(maj));
  try {
    if (partage) {
      try {
        const b = await tdb_lireBulle(id, maj);
        if (b.trouve) return reply({ id, derniere: b.derniere ?? null, source: "table" });
      } catch (_e) { /* table absente ou injoignable : lecture Zendesk */ }
    }
    const j = await lectureGet(base, "/api/v2/tickets/" + id + "/comments.json?sort_order=desc&per_page=1&include=users");
    const c = (j.comments || [])[0];
    let derniere: Record<string, unknown> | null = null;
    if (c) {
      const u = (j.users || []).find((x: any) => x.id === c.author_id);
      const role = !u ? "système" : u.role === "end-user" ? "client" : (u.role === "agent" || u.role === "admin") ? "agent" : "système";
      const txt = tdb_texte(c.plain_body ?? c.body);
      derniere = {
        auteur: u?.name || "",
        role,
        publique: c.public !== false,
        le: c.created_at || "",
        texte: txt.length > tdb_DERNIERE ? txt.slice(0, tdb_DERNIERE).replace(/\s+\S*$/, "") + "…" : txt,
      };
    }
    if (partage) { try { await tdb_ecrireBulle(id, maj, derniere); } catch (_e) { /* sans table : rien d'enregistré */ } }
    return reply({ id, derniere, source: "zendesk" });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e) }, 502);
  }
}

// ===================== Action « remise » (module Z-remise du tableau de bord) : LECTURE SEULE =====================
// { action: "remise" }
//   → tickets SANS AGENT, New ou Open, groupes N1, N2 et CE, ouverts par les demandeurs de la table
//     public.remise_demandeurs (constructeur, nom) : demandes de remise à disposition de fichiers (ajouté le 02/12).
//   La liste des demandeurs n'est PAS dans le code (dépôt public) : elle est dans la table, modifiable dans
//   Supabase > Table Editor (supabase/015_remise_demandeurs.sql).
//   1. Chaque demandeur est retrouvé dans Zendesk par son nom exact (majuscules et accents ignorés), une seule fois :
//      ses identifiants sont enregistrés dans la table (zendesk_ids). Une même personne a souvent PLUSIEURS comptes au
//      même nom (ancienne et nouvelle adresse e-mail) : tous sont gardés (choix du 02/12), recherche = « plusieurs ».
//      Nom introuvable : noté (recherche = introuvable) et recherché de nouveau au plus une fois par jour.
//      Un identifiant saisi à la main (zendesk_id) est toujours gardé en plus.
//   2. Les tickets viennent de la liste réduite des tickets non pris en charge déjà utilisée par Z-TCP (tdb_nonPris :
//      lue au plus une fois par minute pour toute l'équipe) : aucune recherche de tickets en plus, seulement la
//      lecture des détails des tickets retenus (100 par requête).
//   Réponse partagée 2 minutes pour toute l'équipe (table tdb_listes, clé « remise »), comme Z-Prio.
//   { tickets: [... mêmes champs que « client » + constructeur ], demandeurs: { total, trouves, introuvables: [...],
//     ambigus: [...] }, avertissements? }
const tdb_RECHERCHE_DEMANDEUR = 24 * 3600 * 1000;
// Comptes Zendesk d'un demandeur : ceux trouvés par la recherche (zendesk_ids) plus celui saisi à la main (zendesk_id)
const tdb_idsDemandeur = (l: any): number[] =>
  [...new Set([...(Array.isArray(l.zendesk_ids) ? l.zendesk_ids : []), ...(l.zendesk_id ? [l.zendesk_id] : [])].map(Number))];
// force (action « demandeurs », diagnostic) : recherche de nouveau TOUS les noms, même déjà trouvés, et garde pour chacun
// les comptes trouvés (exacts) et, s'il n'y en a pas d'exact, les comptes aux noms proches renvoyés par Zendesk.
async function tdb_demandeursRemise(base: string, warn: string[], force = false) {
  const h = tdb_entetesBase();
  if (!h) throw new Error("clé de service Supabase absente");
  const url = Deno.env.get("SUPABASE_URL") + "/rest/v1/remise_demandeurs";
  const r = await fetch(url + "?select=id,constructeur,nom,zendesk_id,zendesk_ids,recherche,recherche_le&order=constructeur,nom", { headers: h });
  if (!r.ok) throw new Error("table remise_demandeurs : " + r.status + " " + (await r.text()).slice(0, 200) +
    " (créer la table, puis ajouter la colonne zendesk_ids : supabase/015_remise_demandeurs.sql)");
  const lignes: any[] = await r.json();
  // Demandeurs à rechercher : sans compte connu (ou anciennement « ambigu »), et pas recherchés depuis 24 h
  // (30 au plus par appel, 5 à la fois)
  const aChercher = force ? lignes.slice(0, 60) : lignes.filter((l) => !tdb_idsDemandeur(l).length &&
    (!l.recherche_le || l.recherche === "ambigu" || Date.now() - Date.parse(l.recherche_le) > tdb_RECHERCHE_DEMANDEUR)).slice(0, 30);
  for (let i = 0; i < aChercher.length; i += 5) {
    await Promise.all(aChercher.slice(i, i + 5).map(async (l) => {
      try {
        const j = await lectureGet(base, "/api/v2/users/search.json?query=" + encodeURIComponent(l.nom));
        const exacts = (j.users || []).filter((u: any) => tdb_norm(u.name) === tdb_norm(l.nom) && u.active !== false);
        if (force) {
          const fiche = (u: any) => ({ id: u.id, nom: u.name, email: u.email || "", role: u.role, actif: u.active !== false });
          l.comptes = exacts.map(fiche);
          if (!exacts.length) l.proches = (j.users || []).slice(0, 5).map(fiche);
        }
        l.recherche = exacts.length > 1 ? "plusieurs" : exacts.length ? "trouve" : "introuvable";
        l.recherche_le = new Date().toISOString();
        // Tous les comptes au nom exact sont gardés ; les identifiants déjà connus (trouvés avant ou saisis à la main)
        // ne sont jamais effacés, seulement complétés
        const maj: Record<string, unknown> = { recherche: l.recherche, recherche_le: l.recherche_le };
        if (exacts.length) l.zendesk_ids = maj.zendesk_ids = [...new Set([...tdb_idsDemandeur(l), ...exacts.map((u: any) => u.id)])];
        await fetch(url + "?id=eq." + l.id, {
          method: "PATCH", headers: { ...h, Prefer: "return=minimal" }, body: JSON.stringify(maj),
        });
      } catch (e) {
        warn.push("Demandeur « " + l.nom + " » non recherché : " + String((e as Error).message || e));
      }
    }));
  }
  return lignes;
}

async function tdb_remiseZendesk(base: string): Promise<{ ok: boolean; corps: any }> {
  const warn: string[] = [];
  try {
    const [demandeurs, nonPris, champs, groupes, statutsPerso] = await Promise.all([
      tdb_demandeursRemise(base, warn), tdb_nonPris(base, warn),
      tdb_champs(base, warn), tdb_nomsGroupes(base, warn), tdb_statutsPerso(base, warn),
    ]);
    const parId = new Map<string, any>();
    for (const d of demandeurs) for (const id of tdb_idsDemandeur(d)) parId.set(String(id), d); // tous ses comptes
    // Tickets non pris en charge de ces demandeurs, puis leurs détails (à jour) et double contrôle
    const ids = nonPris.liste.filter((c) => c[4] != null && parId.has(String(c[4]))).map((c) => String(c[0]));
    const lus = await tdb_ticketsParIds(base, ids, warn);
    const tickets = lus.filter((t) => parId.has(String(t.requester_id)) &&
      !t.assignee_id && ["new", "open"].includes(t.status) && String(t.group_id) in tdb_GROUPES);

    const libelleStatut: Record<string, string> = {};
    for (const s of statutsPerso) libelleStatut[String(s.id)] = s.libelle;
    const orgs = await tdb_noms(base, "organizations", tickets.map((t) => t.organization_id), warn);
    // Nom du demandeur : celui de la table (pas de lecture Zendesk en plus)
    const users: Record<string, string> = {};
    for (const [id, d] of parId) users[id] = d.nom;
    const liste = tickets.map((t) => ({
      ...tdb_ticket(base, t, champs, users, orgs, groupes),
      constructeur: parId.get(String(t.requester_id))?.constructeur || "",
      statut_perso_id: t.custom_status_id ?? null,
      statut_perso: t.custom_status_id != null ? libelleStatut[String(t.custom_status_id)] || "" : "",
    })).sort((a, b) => String(a.cree_le).localeCompare(String(b.cree_le)));
    const court = (d: any) => ({ constructeur: d.constructeur, nom: d.nom });
    return { ok: true, corps: {
      tickets: liste,
      demandeurs: {
        total: demandeurs.length,
        trouves: demandeurs.filter((d) => tdb_idsDemandeur(d).length).length,
        introuvables: demandeurs.filter((d) => !tdb_idsDemandeur(d).length && d.recherche === "introuvable").map(court),
        ambigus: [], // plus d'ambigus depuis le 02/12 : tous les comptes au même nom sont gardés
      },
      avertissements: warn.length ? warn : undefined,
    } };
  } catch (e) {
    return { ok: false, corps: { erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined } };
  }
}

// ----- Action « demandeurs » (diagnostic du module Z-remise) : LECTURE SEULE dans Zendesk -----
// { action: "demandeurs" } → recherche de nouveau chaque nom de la table remise_demandeurs dans Zendesk (une requête par
// nom, 60 au plus) et renvoie pour chacun : resultat (trouve | plusieurs | introuvable), comptes exacts, et sinon les
// comptes aux noms proches. Met aussi la table à jour (zendesk_ids, recherche). À lancer à la main (bouton « Vérifier »).
async function actionDemandeurs(base: string): Promise<Response> {
  const warn: string[] = [];
  try {
    const lignes = await tdb_demandeursRemise(base, warn, true);
    tdb_prioListes.delete("remise"); // la liste du module sera relue avec les comptes à jour
    const res = lignes.map((l) => ({
      constructeur: l.constructeur, nom: l.nom, resultat: l.recherche, zendesk_ids: tdb_idsDemandeur(l),
      comptes: l.comptes, proches: l.proches,
    }));
    const n = (r: string) => res.filter((x) => x.resultat === r).length;
    return reply({ total: res.length, trouves: n("trouve") + n("plusieurs"), plusieurs: n("plusieurs"),
      introuvables: n("introuvable"), ambigus: n("ambigu"),
      demandeurs: res, avertissements: warn.length ? warn : undefined });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined }, 502);
  }
}

// ===================== Action « pauses » (module ZJ-écart « Pauses à lever », supervision) : LECTURE SEULE =====================
// { action: "pauses" } → TOUS les tickets en pause (statut hold, R&D ou autre) des groupes N1, N2 et CE, quel que soit
//   l'agent (ajouté le 02/12). Le tableau de bord lit ensuite leurs bugs Jira liés (fonction jira, action « zendesk »)
//   et ne garde que ceux dont un bug est Terminé, Ceased, Rejeté ou Résolu.
//   Une recherche par groupe (1000 tickets au plus chacune). Réponse partagée 2 minutes pour toute l'équipe (table
//   tdb_listes, clé « pauses »), comme Z-Prio.
//   { tickets: [... mêmes champs que « agent » + agent (nom de l'agent assigné) ], avertissements? }
async function tdb_pausesZendesk(base: string): Promise<{ ok: boolean; corps: any }> {
  const warn: string[] = [];
  try {
    const [lots, champs, groupes, statutsPerso] = await Promise.all([
      Promise.all(Object.keys(tdb_GROUPES).map((g) => tdb_recherche(base, "type:ticket status:hold group:" + g, warn))),
      tdb_champs(base, warn), tdb_nomsGroupes(base, warn), tdb_statutsPerso(base, warn),
    ]);
    const parId = new Map<string, any>();
    for (const t of lots.flat()) if (t.status === "hold" && String(t.group_id) in tdb_GROUPES) parId.set(String(t.id), t);
    const tickets = [...parId.values()];
    const libelleStatut: Record<string, string> = {};
    for (const s of statutsPerso) libelleStatut[String(s.id)] = s.libelle;
    const [users, orgs] = await Promise.all([
      tdb_noms(base, "users", tickets.flatMap((t) => [t.assignee_id, t.requester_id]), warn),
      tdb_noms(base, "organizations", tickets.map((t) => t.organization_id), warn),
    ]);
    const liste = tickets.map((t) => {
      const temps = Number(tdb_valeur(t, champs.temps));
      const perso = t.custom_status_id != null ? libelleStatut[String(t.custom_status_id)] || "" : "";
      return {
        ...tdb_ticket(base, t, champs, users, orgs, groupes),
        agent: t.assignee_id ? users[String(t.assignee_id)] || String(t.assignee_id) : "",
        etat: String(t.custom_status_id) === tdb_STATUT_PAUSE_RD || tdb_norm(perso) === tdb_LIBELLE_PAUSE_RD ? "pause_rd" : "pause_autre",
        motif_pause: champs.pause ? tdb_libelle(t, champs.pause) : "",
        temps_passe_sec: isFinite(temps) && temps > 0 ? temps : null,
        statut_perso_id: t.custom_status_id ?? null,
        statut_perso: perso,
      };
    }).sort((a, b) => String(a.cree_le).localeCompare(String(b.cree_le)));
    return { ok: true, corps: { tickets: liste, avertissements: warn.length ? warn : undefined } };
  } catch (e) {
    return { ok: false, corps: { erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined } };
  }
}
async function actionPauses(base: string): Promise<Response> {
  const cle = "pauses";
  const m = tdb_prioListes.get(cle);
  if (m && Date.now() - m.maj < tdb_FRAIS_PRIO) return reply({ ...m.corps, source: "memoire", age_s: Math.round((Date.now() - m.maj) / 1000) });
  try {
    const t = await tdb_lireListe(cle);
    if (t && Date.now() - t.maj < tdb_FRAIS_PRIO) {
      tdb_prioListes.set(cle, t);
      return reply({ ...t.corps, source: "table", age_s: Math.round((Date.now() - t.maj) / 1000) });
    }
  } catch (_e) { /* table absente : lecture Zendesk */ }
  const rep = await tdb_pausesZendesk(base);
  if (rep.ok) {
    const maj = Date.now();
    tdb_prioListes.set(cle, { maj, corps: rep.corps });
    try { await tdb_ecrireListe(cle, rep.corps, maj); } catch (_e) { /* sans table : mémoire seule */ }
  }
  return reply({ ...rep.corps, source: "zendesk", age_s: 0 }, rep.ok ? 200 : 502);
}

// ===================== Action « liens_jira » (module Incohérence Zendesk/Jira, supervision) : LECTURE SEULE =====================
// { action: "liens_jira", tickets: ["1306818", ...] } (100 au plus) → bugs Jira liés à chaque ticket CÔTÉ ZENDESK (application
//   Jira du ticket, API /api/services/jira/links). Ajouté le 03/12 : certains liens n'existent que là, sans que le champ Jira
//   « Zendesk Ticket IDs » soit rempli, et la recherche Jira (fonction jira, action « zendesk ») ne les trouve pas.
//   Une requête par ticket, 5 à la fois. → { liens: { "1306818": [{ cle, issue_id }] }, erreurs?: { "id": "message" } }
const tdb_MAX_LIENS = 100;
async function actionLiensJira(base: string, body: any): Promise<Response> {
  const tickets = [...new Set((Array.isArray(body.tickets) ? body.tickets : [])
    .map((x: unknown) => String(x ?? "").trim()).filter((x: string) => /^\d+$/.test(x)))] as string[];
  if (tickets.length > tdb_MAX_LIENS) return reply({ erreur: "Trop de tickets : " + tdb_MAX_LIENS + " au plus par appel." }, 400);
  const liens: Record<string, { cle: string; issue_id: string }[]> = {}, erreurs: Record<string, string> = {};
  let brut: unknown; // réponse Zendesk telle quelle, renvoyée pour un seul ticket (diagnostic de « Vérifier un ticket »)
  const file = [...tickets];
  const travail = async () => {
    for (let id = file.shift(); id; id = file.shift()) {
      try {
        // Paramètre « ticket_id » (le filtre « filter[ticket_id] » est ignoré par Zendesk : vu le 03/12, il renvoyait
        // les 1000 premiers liens du compte, tous tickets confondus)
        const j = await lectureGet(base, "/api/services/jira/links?ticket_id=" + id);
        const tous = Array.isArray(j.links) ? j.links : [];
        if (tickets.length === 1) brut = tous.length > 20 ? { total: j.total, links: tous.slice(0, 20), tronque: true } : j;
        const l = tous.filter((x: any) => String(x.ticket_id ?? id) === id);
        // Filtre encore ignoré : erreur visible plutôt qu'une liste vide trompeuse
        if (tous.length && !l.length && tous.some((x: any) => String(x.ticket_id) !== id)) {
          throw new Error("Zendesk n'a pas filtré les liens sur le ticket (" + (j.total ?? tous.length) + " liens renvoyés)");
        }
        liens[id] = l.map((x: any) => ({ cle: String(x.issue_key || ""), issue_id: String(x.issue_id || "") })).filter((x: any) => x.cle || x.issue_id);
      } catch (e) { erreurs[id] = String((e as Error).message || e); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, tickets.length) }, travail));
  // Toutes les lectures refusées (droits OAuth, application Jira absente…) : erreur visible plutôt qu'une liste vide
  if (tickets.length && Object.keys(erreurs).length === tickets.length) {
    return reply({ erreur: "Liens Jira de Zendesk illisibles : " + Object.values(erreurs)[0] }, 502);
  }
  return reply({ liens, erreurs: Object.keys(erreurs).length ? erreurs : undefined, brut });
}

// ===================== Action « nonpris » (module Z-New du tableau de bord) : LECTURE SEULE =====================
// { action: "nonpris" } → tickets SANS AGENT, New, Open ou AI Agent (Pending, 03/12), groupes N1, N2 et CE, tous clients confondus, du produit
//   « I'Car DMS » (ajouté le 03/12). La page filtre ensuite par catégorie (choix propre à chaque technicien).
//   { action: "nonpris", depuis?: "AAAA-MM-JJ" } : seulement les tickets créés depuis cette date (lundi de la semaine,
//   envoyé par la page), trouvés par une recherche par groupe (04/12 : bien plus rapide que la lecture de tous les non
//   pris en charge). Réponse partagée 2 minutes (table tdb_listes, clé « nonpris:<date> »), comme Z-Prio.
//   { tickets: [... mêmes champs que « client » ], categories: [libellés de la liste Catégorie de Zendesk], avertissements? }
const tdb_PRODUIT_NONPRIS = "icardms"; // « I'Car DMS », comparé sans majuscules, accents, espaces ni ponctuation
// Statut personnalisé « AI Agent » (catégorie Pending, identifiant relevé dans le tableau de bord) : ces tickets sans agent
// sont aussi « non pris en charge » (ajouté le 03/12). Le libellé sert de secours si l'identifiant change.
const tdb_STATUT_AI_AGENT = "27442754279068";
const tdb_LIBELLE_AI_AGENT = "ai agent";
async function tdb_nonPrisZendesk(base: string, depuis: string): Promise<{ ok: boolean; corps: any }> {
  const warn: string[] = [];
  try {
    // 04/12 (plus rapide) : une recherche par groupe des tickets sans agent New, Open ou Pending (status<hold) CRÉÉS
    // depuis la date demandée (la page n'affiche que ceux-là). La recherche renvoie les tickets complets : plus de
    // lecture de toute la liste des non pris en charge, ni de relecture des détails par 100. Une recherche en échec
    // fait échouer l'ensemble : la page garde la liste précédente.
    const [lots, champs, groupes, statutsPerso] = await Promise.all([
      Promise.all(Object.keys(tdb_GROUPES).map((g) =>
        tdb_recherche(base, "type:ticket assignee:none status<hold group:" + g + " created>=" + depuis, warn))),
      tdb_champs(base, warn), tdb_nomsGroupes(base, warn), tdb_statutsPerso(base, warn),
    ]);
    if (!champs.produit) throw new Error("champ Produit introuvable dans Zendesk : impossible de filtrer sur I'Car DMS");
    const libelleStatut: Record<string, string> = {};
    for (const s of statutsPerso) libelleStatut[String(s.id)] = s.libelle;
    const estAiAgent = (t: any) => String(t.custom_status_id) === tdb_STATUT_AI_AGENT ||
      tdb_norm(libelleStatut[String(t.custom_status_id)] || "") === tdb_LIBELLE_AI_AGENT;
    const parId = new Map<string, any>();
    for (const t of lots.flat()) parId.set(String(t.id), t);
    const cle = (s: string) => tdb_norm(s).replace(/[^a-z0-9]/g, "");
    // Double contrôle : sans agent, New, Open ou AI Agent, groupes N1, N2 ou CE, produit I'Car DMS
    const tickets = [...parId.values()].filter((t) => !t.assignee_id &&
      (["new", "open"].includes(t.status) || (t.status === "pending" && estAiAgent(t))) &&
      String(t.group_id) in tdb_GROUPES && cle(tdb_libelle(t, champs.produit)).includes(tdb_PRODUIT_NONPRIS));
    const [users, orgs] = await Promise.all([
      tdb_noms(base, "users", tickets.map((t) => t.requester_id), warn),
      tdb_noms(base, "organizations", tickets.map((t) => t.organization_id), warn),
    ]);
    const liste = tickets.map((t) => ({
      ...tdb_ticket(base, t, champs, users, orgs, groupes),
      statut_perso_id: t.custom_status_id ?? null,
      statut_perso: t.custom_status_id != null ? libelleStatut[String(t.custom_status_id)] || "" : "",
    })).sort((a, b) => String(a.cree_le).localeCompare(String(b.cree_le)));
    const categories = champs.categorie
      ? [...new Set((champs.categorie.custom_field_options || []).map((o: any) => String(o.name).split("::").pop()!.trim()))]
      : [];
    return { ok: true, corps: { tickets: liste, categories, avertissements: warn.length ? warn : undefined } };
  } catch (e) {
    return { ok: false, corps: { erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined } };
  }
}
async function actionNonPris(base: string, body: any): Promise<Response> {
  // Date de début envoyée par la page (lundi de la semaine, heure locale) ; un jour de marge pour le décalage horaire
  // (la page refiltre à l'heure près). Sans date : 7 jours. Une liste partagée par date.
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(body.depuis || "")) ? Date.parse(String(body.depuis)) : Date.now() - 7 * tdb_JOUR;
  const depuis = new Date(d - tdb_JOUR).toISOString().slice(0, 10);
  const cle = "nonpris:" + depuis;
  const m = tdb_prioListes.get(cle);
  if (m && Date.now() - m.maj < tdb_FRAIS_PRIO) return reply({ ...m.corps, source: "memoire", age_s: Math.round((Date.now() - m.maj) / 1000) });
  try {
    const t = await tdb_lireListe(cle);
    if (t && Date.now() - t.maj < tdb_FRAIS_PRIO) {
      tdb_prioListes.set(cle, t);
      return reply({ ...t.corps, source: "table", age_s: Math.round((Date.now() - t.maj) / 1000) });
    }
  } catch (_e) { /* table absente : lecture Zendesk */ }
  const rep = await tdb_nonPrisZendesk(base, depuis);
  if (rep.ok) {
    const maj = Date.now();
    tdb_prioListes.set(cle, { maj, corps: rep.corps });
    try { await tdb_ecrireListe(cle, rep.corps, maj); } catch (_e) { /* sans table : mémoire seule */ }
  }
  return reply({ ...rep.corps, source: "zendesk", age_s: 0 }, rep.ok ? 200 : 502);
}

// ===================== Action « meteo » (module Météo TCP du tableau de bord) : LECTURE SEULE =====================
// { action: "meteo", groupes: ["grp_c123456", …] } (40 au plus : les clients de la Météo, table tdb_meteo_clients)
//   → { groupes: [{ groupe, nb, par_tag, par_organisation } | { groupe, erreur }], liste_non_pris: { source, age_s } }
//   Même compte que Z-TCP (action « client ») : tickets SANS AGENT, New ou Open, groupes N1, N2 et CE, dont l'organisation
//   porte le tag du groupe client, plus ceux qui portent le tag eux-mêmes. Aucune recherche de tickets : tout vient de la
//   liste réduite partagée de Z-TCP (tdb_nonPris, une minute), qui garde aussi les tags grp_c des tickets (10/12).
//   Organisations de chaque tag : gardées 1 heure (mémoire de l'instance, puis table tdb_memoire « orgs_tag:<code> »).
//   Réponse partagée 2 minutes pour toute l'équipe (table tdb_listes, clé « meteo:<codes> »), comme Z-Prio.
const tdb_FRAIS_ORGS_TAG = 60 * 60 * 1000;
const tdb_orgsTag = new Map<string, { maj: number; ids: string[] }>();
async function tdb_idsOrgsDuTag(base: string, code: string, warn: string[]): Promise<string[]> {
  const m = tdb_orgsTag.get(code);
  if (m && Date.now() - m.maj < tdb_FRAIS_ORGS_TAG) return m.ids;
  const cle = "orgs_tag:" + code;
  try {
    const t = await tdb_lireMemoire(cle);
    if (t && Date.now() - t.maj < tdb_FRAIS_ORGS_TAG && Array.isArray(t.valeur)) {
      tdb_orgsTag.set(code, { maj: t.maj, ids: t.valeur });
      return t.valeur;
    }
  } catch (_e) { /* table absente : lecture Zendesk */ }
  const ids = (await tdb_orgsDuTag(base, code, warn)).map((o: any) => String(o.id));
  const maj = Date.now();
  tdb_orgsTag.set(code, { maj, ids });
  try { await tdb_ecrireMemoire(cle, ids, maj); } catch (_e) { /* sans table : mémoire seule */ }
  return ids;
}
async function tdb_meteoZendesk(base: string, codes: string[]): Promise<{ ok: boolean; corps: any }> {
  const warn: string[] = [];
  try {
    const nonPris = await tdb_nonPris(base, warn);
    // Un groupe client en échec n'empêche pas les autres : il est renvoyé avec son erreur (la page l'affiche « ? »)
    const groupes = await Promise.all(codes.map(async (code) => {
      try {
        const orgs = new Set(await tdb_idsOrgsDuTag(base, code, warn));
        const org = new Set<string>(), tag = new Set<string>();
        for (const c of nonPris.liste) {
          if (c[1] != null && orgs.has(String(c[1]))) org.add(String(c[0]));
          if ((c[5] || []).includes(code)) tag.add(String(c[0]));
        }
        return { groupe: code, nb: new Set([...org, ...tag]).size, par_tag: tag.size, par_organisation: org.size };
      } catch (e) {
        return { groupe: code, erreur: String((e as Error).message || e) };
      }
    }));
    if (groupes.every((g: any) => g.erreur)) throw new Error((groupes[0] as any).erreur);
    return { ok: true, corps: {
      groupes,
      liste_non_pris: { source: nonPris.source, age_s: Math.round((Date.now() - nonPris.maj) / 1000) },
      avertissements: warn.length ? warn : undefined,
    } };
  } catch (e) {
    return { ok: false, corps: { erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined } };
  }
}
async function actionMeteo(base: string, body: any): Promise<Response> {
  const codes = [...new Set((Array.isArray(body.groupes) ? body.groupes : []).map((g: any) => String(g).trim().toLowerCase()))].sort() as string[];
  if (!codes.length || codes.length > 40 || !codes.every((c) => /^grp_c\d+$/.test(c))) {
    return reply({ erreur: "groupes attendus : de 1 à 40 codes grp_c suivis de chiffres" }, 400);
  }
  const cle = "meteo:" + codes.join(",");
  const m = tdb_prioListes.get(cle);
  if (m && Date.now() - m.maj < tdb_FRAIS_PRIO) return reply({ ...m.corps, source: "memoire", age_s: Math.round((Date.now() - m.maj) / 1000) });
  try {
    const t = await tdb_lireListe(cle);
    if (t && Date.now() - t.maj < tdb_FRAIS_PRIO) {
      tdb_prioListes.set(cle, t);
      return reply({ ...t.corps, source: "table", age_s: Math.round((Date.now() - t.maj) / 1000) });
    }
  } catch (_e) { /* table absente : lecture Zendesk */ }
  const rep = await tdb_meteoZendesk(base, codes);
  // Un compte partiel (un groupe en erreur) n'est pas partagé : le suivant relira Zendesk
  if (rep.ok && !rep.corps.groupes.some((g: any) => g.erreur)) {
    const maj = Date.now();
    tdb_prioListes.set(cle, { maj, corps: rep.corps });
    try { await tdb_ecrireListe(cle, rep.corps, maj); } catch (_e) { /* sans table : mémoire seule */ }
  }
  return reply({ ...rep.corps, source: "zendesk", age_s: 0 }, rep.ok ? 200 : 502);
}

async function actionRemise(base: string): Promise<Response> {
  const cle = "remise";
  const m = tdb_prioListes.get(cle); // même mémoire que les listes Prio (clé différente)
  if (m && Date.now() - m.maj < tdb_FRAIS_PRIO) return reply({ ...m.corps, source: "memoire", age_s: Math.round((Date.now() - m.maj) / 1000) });
  try {
    const t = await tdb_lireListe(cle);
    if (t && Date.now() - t.maj < tdb_FRAIS_PRIO) {
      tdb_prioListes.set(cle, t);
      return reply({ ...t.corps, source: "table", age_s: Math.round((Date.now() - t.maj) / 1000) });
    }
  } catch (_e) { /* table absente : lecture Zendesk */ }
  const rep = await tdb_remiseZendesk(base);
  if (rep.ok) {
    const maj = Date.now();
    tdb_prioListes.set(cle, { maj, corps: rep.corps });
    try { await tdb_ecrireListe(cle, rep.corps, maj); } catch (_e) { /* sans table : mémoire seule */ }
  }
  return reply({ ...rep.corps, source: "zendesk", age_s: 0 }, rep.ok ? 200 : 502);
}

// ===================== Demandes de priorisation (024, 22/12) =====================
// Formulaire ouvert (sans compte) → demande « a_confirmer » → lien reçu par e-mail → « en_attente » → décision de la
// supervision dans Richard (zendesk-affecter) → e-mail au demandeur. Table tdb_demandes_prio : RLS sans règle, seule la clé de service passe.

const DEM_MOTIFS = ["Activité bloquée", "Risque de perte du client", "Vente ou renouvellement en cours", "Escalade côté client", "Date butoir", "Autre"];
const DEM_SOURCES = ["Le client", "Moi-même", "Direction interne", "Constructeur ou partenaire"];
const DEM_URGENCES = ["Haute", "Critique"];
const DEM_PAR_HEURE = 5;            // demandes par adresse e-mail et par heure
const DEM_CONFIRMATION_H = 24;      // durée de validité du lien de confirmation
const DEM_GARDE_JOURS = 365;        // demandes traitées gardées 12 mois
// Libellés anglais des valeurs (enregistrées en français) pour les e-mails aux demandeurs anglophones
const DEM_EN: Record<string, string> = {
  "Activité bloquée": "Business blocked", "Risque de perte du client": "Risk of losing the customer",
  "Vente ou renouvellement en cours": "Sale or renewal in progress", "Escalade côté client": "Customer escalation",
  "Date butoir": "Deadline", "Autre": "Other", "Haute": "High", "Critique": "Critical",
};

function dem_config() {
  return {
    mail: (Deno.env.get("DEMANDES_MODE") || "").trim().toLowerCase() === "mail",
    domaines: (Deno.env.get("DEMANDES_DOMAINES") || "").split(",").map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean),
    expediteur: (Deno.env.get("DEMANDES_EXPEDITEUR") || "").trim(),
    page: (Deno.env.get("DEMANDES_PAGE") || "").trim(),
    resend: (Deno.env.get("RESEND_API_KEY") || "").trim(),
  };
}

// Limite d'appels par adresse IP (par instance) : protège le quota Zendesk contre les abus de la page ouverte
const dem_appels = new Map<string, number[]>();
function dem_tropDAppels(req: Request, max = 30): boolean {
  const ip = (req.headers.get("x-forwarded-for") || "?").split(",")[0].trim();
  const now = Date.now(), liste = (dem_appels.get(ip) || []).filter((t) => now - t < 60_000);
  liste.push(now);
  if (dem_appels.size > 5000) dem_appels.clear();
  dem_appels.set(ip, liste);
  return liste.length > max;
}

async function dem_table(chemin: string, init: RequestInit = {}): Promise<any> {
  const h = tdb_entetesBase();
  if (!h) throw new Error("clé de service Supabase absente");
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/tdb_demandes_prio" + chemin, {
    ...init, headers: { ...h, ...((init.headers as Record<string, string>) || {}) },
  });
  if (!r.ok) {
    const t = (await r.text()).slice(0, 200);
    throw new Error(r.status === 404 ? "table tdb_demandes_prio absente : exécuter supabase/024_tdb_demandes_prio.sql" : "table tdb_demandes_prio : " + r.status + " " + t);
  }
  const txt = await r.text();
  return txt ? JSON.parse(txt) : null;
}

// Ménage : liens non confirmés expirés, demandes traitées de plus de 12 mois
async function dem_menage() {
  const exp = new Date(Date.now() - DEM_CONFIRMATION_H * 3600_000).toISOString();
  const vieux = new Date(Date.now() - DEM_GARDE_JOURS * 86400_000).toISOString();
  await dem_table("?statut=eq.a_confirmer&cree_le=lt." + exp, { method: "DELETE", headers: { Prefer: "return=minimal" } });
  await dem_table("?statut=in.(acceptee,refusee)&traite_le=lt." + vieux, { method: "DELETE", headers: { Prefer: "return=minimal" } });
}

async function dem_sha256(texte: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texte));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const dem_esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const dem_txt = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);

// Nom du client d'un ticket, par son groupe client grp_c (23/12, demandé pour la page) : tag grp_c du ticket, sinon celui de
// son organisation ; nom = même règle que Z-TCP (tdb_nomClient sur les organisations du tag). Gardé 24 h (mémoire de
// l'instance puis table tdb_memoire « nom_client:<code> »). Vide si introuvable : le nom est un plus, jamais bloquant.
const dem_nomsClients = new Map<string, { maj: number; nom: string }>();
const DEM_FRAIS_NOM = 24 * 3600_000;
async function dem_nomClient(base: string, t: any): Promise<string> {
  try {
    let code = tdb_tagsClient(t.tags)[0] || "";
    if (!code && t.organization_id) {
      const o = (await lectureGet(base, "/api/v2/organizations/" + t.organization_id + ".json")).organization;
      code = tdb_tagsClient(o?.tags)[0] || "";
      if (!code) return "";
    }
    if (!code) return "";
    const m = dem_nomsClients.get(code);
    if (m && Date.now() - m.maj < DEM_FRAIS_NOM) return m.nom;
    try {
      const l = await tdb_lireMemoire("nom_client:" + code);
      if (l && Date.now() - l.maj < DEM_FRAIS_NOM && typeof l.valeur === "string") { dem_nomsClients.set(code, { maj: l.maj, nom: l.valeur }); return l.valeur; }
    } catch (_e) { /* table absente : lecture Zendesk */ }
    const nom = tdb_nomClient(code, (await tdb_orgsDuTag(base, code, [])).map((o: any) => String(o.name)));
    const maj = Date.now();
    dem_nomsClients.set(code, { maj, nom });
    try { await tdb_ecrireMemoire("nom_client:" + code, nom, maj); } catch (_e) { /* sans table : mémoire seule */ }
    return nom;
  } catch (_e) { return ""; }
}

// État d'un ticket, réduit au nécessaire pour la page ouverte : pas de sujet ; nom du client par son grp_c (23/12)
type dem_Etat = { existe: boolean; ferme?: boolean; pris?: boolean; agent?: string; prioritaire?: boolean; client?: string };
async function dem_etatTicket(base: string, id: string): Promise<dem_Etat> {
  let t: any;
  try { t = (await lectureGet(base, "/api/v2/tickets/" + id + ".json")).ticket; }
  catch (e) { if (/Zendesk 404/.test(String((e as Error).message))) return { existe: false }; throw e; }
  if (!t) return { existe: false };
  const [agent, client] = await Promise.all([
    t.assignee_id ? lectureGet(base, "/api/v2/users/" + t.assignee_id + ".json").then((j: any) => String(j.user?.name || "")).catch(() => "") : Promise.resolve(""),
    dem_nomClient(base, t),
  ]);
  return { existe: true, client, ferme: ["solved", "closed"].includes(t.status), pris: !!t.assignee_id, agent, prioritaire: (t.tags || []).includes("ticket_challenge") };
}

async function actionDemandeTicket(base: string, body: any): Promise<Response> {
  const id = String(body.ticket ?? "").trim();
  if (!/^\d{1,12}$/.test(id)) return reply({ erreur: "Numéro de ticket invalide", code: "numero" }, 400);
  return reply(await dem_etatTicket(base, id));
}

// ----- E-mails (Resend, appel direct de son API) -----
async function dem_mail(a: string, sujet: string, html: string, texte: string): Promise<void> {
  const c = dem_config();
  if (!c.resend || !c.expediteur) throw new Error("Envoi d'e-mails non configuré (secrets RESEND_API_KEY et DEMANDES_EXPEDITEUR)");
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + c.resend, "Content-Type": "application/json" },
    body: JSON.stringify({ from: c.expediteur, to: [a], subject: sujet, html, text: texte }),
  });
  if (!r.ok) throw new Error("Resend " + r.status + " : " + (await r.text()).slice(0, 300));
}
function dem_gabarit(titre: string, paragraphes: string[], bouton?: { texte: string; lien: string }): string {
  return `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d2430;max-width:560px">` +
    `<h2 style="font-size:18px;margin:0 0 14px">${dem_esc(titre)}</h2>` +
    paragraphes.map((p) => `<p style="margin:0 0 12px">${p}</p>`).join("") +
    (bouton ? `<p style="margin:20px 0"><a href="${dem_esc(bouton.lien)}" style="background:#2a6fdb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:bold;display:inline-block">${dem_esc(bouton.texte)}</a></p>` : "") +
    `</div>`;
}
const dem_val = (v: string, en: boolean) => (en ? DEM_EN[v] || v : v);

async function dem_mailConfirmation(d: any, jeton: string) {
  const c = dem_config(), en = d.langue === "en";
  if (!c.page) throw new Error("Adresse du formulaire non configurée (secret DEMANDES_PAGE)");
  const lien = c.page + (c.page.includes("?") ? "&" : "?") + "confirmer=" + jeton;
  const n = dem_esc(d.nom), t = "#" + d.ticket_id, m = dem_esc(dem_val(d.motif, en)), u = dem_esc(dem_val(d.urgence, en));
  const sujet = en ? `Confirm your priority request – ticket ${t}` : `Confirmez votre demande de priorité – ticket ${t}`;
  const p = en
    ? [`Hello ${n},`, `You asked for ticket <b>${t}</b> to be prioritized (${m}, urgency: ${u}).`,
       `To send it to the support team, please confirm it. This link is valid for ${DEM_CONFIRMATION_H} hours.`,
       `If you did not make this request, simply ignore this e-mail.`]
    : [`Bonjour ${n},`, `Vous avez demandé la priorisation du ticket <b>${t}</b> (${m}, urgence : ${u}).`,
       `Pour l'envoyer à l'équipe support, confirmez-la. Ce lien est valable ${DEM_CONFIRMATION_H} heures.`,
       `Si vous n'êtes pas à l'origine de cette demande, ignorez simplement ce message.`];
  const bouton = { texte: en ? "Confirm my request" : "Confirmer ma demande", lien };
  await dem_mail(d.email, sujet, dem_gabarit(sujet, p, bouton), p.map((x) => x.replace(/<[^>]+>/g, "")).join("\n\n") + "\n\n" + lien);
}

async function actionDemandeEnvoyer(base: string, body: any): Promise<Response> {
  const c = dem_config();
  // Champ piège invisible : rempli = robot. On répond comme si tout allait bien, sans rien enregistrer.
  if (String(body.site ?? "").trim()) return reply({ ok: true });
  if (!c.domaines.length) return reply({ erreur: "Formulaire non configuré (secret DEMANDES_DOMAINES)" }, 500);
  const d = {
    nom: dem_txt(body.nom, 120), email: dem_txt(body.email, 200).toLowerCase(), fonction: dem_txt(body.fonction, 80),
    langue: body.langue === "en" ? "en" : "fr", ticket_id: dem_txt(body.ticket, 12),
    motif: dem_txt(body.motif, 80), urgence: dem_txt(body.urgence, 20), etendue: dem_txt(body.etendue, 80) || null,
    pourquoi: dem_txt(body.pourquoi, 1000), source: dem_txt(body.source, 80),
    contact: dem_txt(body.contact, 120) || null, canal: dem_txt(body.canal, 40) || null,
  };
  const champ = (code: string, erreur: string) => reply({ erreur, code }, 400);
  if (d.nom.length < 2) return champ("nom", "Nom manquant");
  const m = d.email.match(/^[^\s@]+@([^\s@]+\.[^\s@]+)$/);
  if (!m) return champ("email", "Adresse e-mail invalide");
  if (!c.domaines.includes(m[1])) return champ("domaine", "Seules les adresses e-mail de l'entreprise sont acceptées");
  if (!d.fonction) return champ("fonction", "Fonction manquante");
  if (!/^\d{1,12}$/.test(d.ticket_id)) return champ("ticket", "Numéro de ticket invalide");
  if (!DEM_MOTIFS.includes(d.motif)) return champ("motif", "Motif invalide");
  if (!DEM_URGENCES.includes(d.urgence)) return champ("urgence", "Urgence invalide");
  if (!d.pourquoi) return champ("pourquoi", "Explication manquante");
  if (!DEM_SOURCES.includes(d.source)) return champ("source", "Origine invalide");

  await dem_menage();
  const heure = new Date(Date.now() - 3600_000).toISOString();
  const recentes = await dem_table("?select=id&email=eq." + encodeURIComponent(d.email) + "&cree_le=gt." + heure);
  if (recentes.length >= DEM_PAR_HEURE) return reply({ erreur: "Trop de demandes envoyées depuis cette adresse. Réessayez dans une heure.", code: "limite" }, 429);
  const enCours = await dem_table("?select=id&ticket_id=eq." + d.ticket_id + "&statut=in.(a_confirmer,en_attente)");
  if (enCours.length) return reply({ erreur: "Une demande est déjà en cours pour ce ticket.", code: "doublon" }, 409);

  // Contrôle côté serveur, quoi qu'affiche la page
  const e = await dem_etatTicket(base, d.ticket_id);
  if (!e.existe) return reply({ erreur: "Ticket introuvable dans Zendesk.", code: "introuvable" }, 404);
  if (e.ferme) return reply({ erreur: "Ce ticket est déjà résolu.", code: "ferme" }, 409);
  if (e.pris) return reply({ erreur: "Ce ticket est déjà pris en charge.", code: "pris", agent: e.agent }, 409);
  if (e.prioritaire) return reply({ erreur: "Ce ticket est déjà prioritaire.", code: "prioritaire" }, 409);

  // Sans e-mails : la demande est transmise tout de suite (adresse non vérifiée, mais limitée au domaine de l'entreprise)
  if (!c.mail) {
    await dem_table("", { method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ ...d, ticket_id: Number(d.ticket_id), statut: "en_attente", confirme_le: new Date().toISOString() }) });
    return reply({ ok: true, transmise: true });
  }
  const jeton = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const [ligne] = await dem_table("", {
    method: "POST", headers: { Prefer: "return=representation" },
    body: JSON.stringify({ ...d, ticket_id: Number(d.ticket_id), jeton_hash: await dem_sha256(jeton) }),
  });
  try {
    await dem_mailConfirmation(ligne, jeton);
  } catch (err) {
    // Sans e-mail, la demande ne pourrait jamais être confirmée : on l'efface et on prévient la page
    await dem_table("?id=eq." + ligne.id, { method: "DELETE", headers: { Prefer: "return=minimal" } }).catch(() => {});
    return reply({ erreur: "L'e-mail de confirmation n'a pas pu être envoyé. Réessayez plus tard.", detail: String((err as Error).message || err), code: "mail" }, 502);
  }
  return reply({ ok: true });
}

async function actionDemandeConfirmer(body: any): Promise<Response> {
  const jeton = String(body.jeton ?? "").trim();
  if (!/^[0-9a-f]{64}$/.test(jeton)) return reply({ erreur: "Lien de confirmation invalide.", code: "jeton" }, 400);
  const exp = new Date(Date.now() - DEM_CONFIRMATION_H * 3600_000).toISOString();
  const lignes = await dem_table("?jeton_hash=eq." + (await dem_sha256(jeton)) + "&statut=eq.a_confirmer&cree_le=gt." + exp + "&select=ticket_id,langue", {
    method: "PATCH", headers: { Prefer: "return=representation" },
    body: JSON.stringify({ statut: "en_attente", confirme_le: new Date().toISOString(), jeton_hash: null }),
  });
  if (!lignes.length) return reply({ erreur: "Ce lien a expiré ou a déjà été utilisé.", code: "expire" }, 410);
  return reply({ ok: true, ticket: lignes[0].ticket_id, langue: lignes[0].langue });
}

// Liste pour le module de Richard : demandes en attente (avec l'état actuel du ticket) ou traitées depuis 30 jours
async function actionDemandes(base: string, body: any): Promise<Response> {
  const warn: string[] = [];
  try { await dem_menage(); } catch (e) { return reply({ erreur: String((e as Error).message || e) }, 500); }
  const traitees = body.vue === "traitees";
  const champs = "id,cree_le,confirme_le,statut,nom,email,fonction,langue,produit,ticket_id,motif,urgence,etendue,pourquoi,source,contact,canal,traite_par,traite_le,raison,mail_envoye_le,mail_erreur";
  const filtre = traitees
    ? "&statut=in.(acceptee,refusee)&traite_le=gt." + new Date(Date.now() - 30 * 86400_000).toISOString() + "&order=traite_le.desc"
    : "&statut=eq.en_attente&order=confirme_le.asc";
  const demandes = await dem_table("?select=" + champs + filtre + "&limit=200");
  // État actuel des tickets : sujet, statut, agent, déjà prioritaire (lecture Zendesk, 100 tickets par requête)
  const ids = [...new Set(demandes.map((d: any) => String(d.ticket_id)))] as string[];
  const tickets = ids.length ? await tdb_ticketsParIds(base, ids, warn) : [];
  // Mêmes champs que les autres modules (bulle au survol : description, client, demandeur, catégorie, dates), plus l'agent
  const [users, orgs, champsZd, groupes] = await Promise.all([
    tdb_noms(base, "users", tickets.flatMap((t: any) => [t.assignee_id, t.requester_id]).filter(Boolean), warn),
    tdb_noms(base, "organizations", tickets.map((t: any) => t.organization_id).filter(Boolean), warn),
    tickets.length ? tdb_champs(base, warn) : Promise.resolve({}),
    tickets.length ? tdb_nomsGroupes(base, warn) : Promise.resolve({}),
  ]);
  const parId: Record<string, any> = {};
  for (const t of tickets) {
    parId[String(t.id)] = { ...tdb_ticket(base, t, champsZd, users, orgs, groupes),
      agent: t.assignee_id ? users[String(t.assignee_id)] || "?" : "", prioritaire: (t.tags || []).includes("ticket_challenge") };
  }
  return reply({ demandes: demandes.map((d: any) => ({ ...d, ticket: parId[String(d.ticket_id)] || null })), mail: dem_config().mail, warn });
}
