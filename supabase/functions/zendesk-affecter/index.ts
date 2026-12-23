// Fonction Supabase « zendesk-affecter » : MODIFIE Zendesk (assigné des tickets).
// Corps attendu :
//   { "affectations": [ { "ticket": "12345", "agent_id": 987654, "groupe_id": 360000000, "note": "…" }, ... ], "essai": true }
// - note (facultatif) : écrite en note interne (commentaire privé) sur le ticket, dans la même mise à jour
// - agent_id : identifiant Zendesk de l'agent (renvoyé par la fonction zendesk-verif)
// - groupe_id (facultatif) : groupe de destination (« nouveau_groupe_id » renvoyé par zendesk-verif)
// - essai: true → ne modifie rien, renvoie seulement ce qui serait fait
//
// Mêmes secrets que zendesk-verif (ZENDESK_SUBDOMAIN, ZENDESK_CLIENT_ID, ZENDESK_CLIENT_SECRET).
// Le client OAuth doit autoriser le droit « tickets:write ».
// Dans Zendesk, les modifications apparaissent faites par le compte qui a créé le client OAuth.
//
// Autre action (22/12) : { "action": "demande_decider", ... } → décision de la supervision sur une demande de priorisation
// (pose le tag ticket_challenge si acceptée). Voir la section en fin de fichier. Secret propre : DEMANDES_MODE (et, en
// mode « mail », RESEND_API_KEY, DEMANDES_EXPEDITEUR). zendesk-tableau reste en lecture seule sur Zendesk.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cle-admin",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

// Utilisateur connecté au programme, ou test du tableau de bord avec l'en-tête « x-cle-admin » = clé secrète du projet
async function allowed(req: Request): Promise<boolean> {
  const url = Deno.env.get("SUPABASE_URL");
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (token) {
    const r = await fetch(url + "/auth/v1/user", {
      headers: { Authorization: "Bearer " + token, apikey: Deno.env.get("SUPABASE_ANON_KEY") || "" },
    });
    if (r.ok) {
      // Compte connecté : il doit aussi être membre de l'application (table members, fonction is_member)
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

// Zendesk limite le nombre de requêtes par minute : en cas de refus (429), on attend puis on réessaie (3 fois au plus)
async function zfetch(url: string, init: RequestInit): Promise<Response> {
  for (let i = 0; ; i++) {
    const r = await fetch(url, init);
    if (r.status !== 429 || i >= 3) return r;
    const wait = Math.min(Number(r.headers.get("Retry-After")) || 2 * (i + 1), 30);
    await new Promise((res) => setTimeout(res, wait * 1000));
  }
}

let cached: { token: string; until: number } | null = null;
async function zendeskToken(base: string): Promise<string> {
  if (cached && Date.now() < cached.until) return cached.token;
  const r = await fetch(base + "/oauth/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: Deno.env.get("ZENDESK_CLIENT_ID"),
      client_secret: Deno.env.get("ZENDESK_CLIENT_SECRET"),
      scope: "read tickets:write", // « read » : nécessaire pour suivre la tâche de mise à jour (job_statuses)
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw new Error("Jeton OAuth refusé par Zendesk (" + r.status + ") : " + (j.error_description || j.error || JSON.stringify(j)));
  }
  cached = { token: j.access_token, until: Date.now() + (j.expires_in || 1800) * 1000 - 60_000 };
  return cached.token;
}

async function zcall(base: string, method: string, path: string, body?: unknown) {
  const r = await zfetch(base + path, {
    method,
    headers: { Authorization: "Bearer " + (await zendeskToken(base)), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) cached = null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Zendesk " + r.status + " sur " + path + " : " + JSON.stringify(j));
  return j;
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ erreur: "Méthode non autorisée" }, 405);
  if (!(await allowed(req))) return reply({ erreur: "Non connecté" }, 401);

  const sub = Deno.env.get("ZENDESK_SUBDOMAIN");
  if (!sub || !Deno.env.get("ZENDESK_CLIENT_ID") || !Deno.env.get("ZENDESK_CLIENT_SECRET")) {
    return reply({ erreur: "Secrets Zendesk manquants" }, 500);
  }
  const base = "https://" + sub.replace(/\.zendesk\.com.*$/i, "") + ".zendesk.com";
  const body = await req.json().catch(() => ({}));
  // Décision sur une demande de priorisation (22/12) : branche à part, les affectations ci-dessous ne changent pas
  if (body.action === "demande_decider") return await actionDemandeDecider(req, base, body);
  const list: any[] = Array.isArray(body.affectations) ? body.affectations : [];
  if (!list.length) return reply({ erreur: "Aucune affectation reçue" }, 400);

  // Contrôle des données reçues avant tout envoi à Zendesk
  const results: Record<string, any> = {};
  // groupe_id (facultatif) : groupe de destination, quand le ticket doit quitter son groupe actuel (file d'arrivée)
  // note (facultative) : texte écrit en NOTE INTERNE (commentaire privé, invisible du client) sur le ticket
  const valid: { id: number; assignee_id: number; group_id?: number; comment?: { body: string; public: false } }[] = [];
  for (const a of list) {
    const t = String(a?.ticket ?? "").trim(), ag = Number(a?.agent_id), gr = a?.groupe_id == null ? null : Number(a.groupe_id);
    const note = typeof a?.note === "string" ? a.note.trim().slice(0, 20000) : "";
    if (!/^\d+$/.test(t)) { results[t] = { ticket: t, ok: false, raison: "pas un numéro de ticket Zendesk" }; continue; }
    if (!Number.isInteger(ag) || ag <= 0) { results[t] = { ticket: t, ok: false, raison: "agent Zendesk inconnu" }; continue; }
    if (gr !== null && (!Number.isInteger(gr) || gr <= 0)) { results[t] = { ticket: t, ok: false, raison: "groupe Zendesk invalide" }; continue; }
    const v: any = { id: Number(t), assignee_id: ag };
    if (gr) v.group_id = gr;
    if (note) v.comment = { body: note, public: false };
    valid.push(v);
  }
  if (body.essai) {
    // Rien n'est modifié, mais on vérifie que Zendesk accorde bien le droit d'écriture (tickets:write)
    let droit_ecriture: unknown = true;
    try { await zendeskToken(base); } catch (e) { droit_ecriture = String((e as Error).message || e); }
    for (const v of valid) results[String(v.id)] = { ticket: String(v.id), ok: true, essai: true, agent_id: v.assignee_id, groupe_id: v.group_id, note: v.comment?.body };
    return reply({ essai: true, droit_ecriture, resultats: Object.values(results) });
  }

  try {
    // Mise à jour en lot (100 tickets max par appel), chaque ticket avec son propre assigné.
    // Zendesk traite le lot en différé : on suit la tâche jusqu'à la fin (60 s max par lot).
    for (let i = 0; i < valid.length; i += 100) {
      const part = valid.slice(i, i + 100);
      const job = (await zcall(base, "PUT", "/api/v2/tickets/update_many.json", { tickets: part })).job_status;
      // À partir d'ici, Zendesk a accepté le lot : une erreur de suivi ne veut pas dire que rien n'a été fait
      let st = job, waited = 0, suivi = "";
      try {
        while (st && !["completed", "failed", "killed"].includes(st.status) && waited < 60_000) {
          await sleep(1500); waited += 1500;
          st = (await zcall(base, "GET", "/api/v2/job_statuses/" + job.id + ".json")).job_status;
        }
      } catch (e) {
        suivi = String((e as Error).message || e);
      }
      if (suivi) {
        for (const p of part) results[String(p.id)] = { ticket: String(p.id), ok: false, raison: "envoyé à Zendesk, résultat non vérifiable (" + suivi + ") : à contrôler dans Zendesk" };
        continue;
      }
      const byId: Record<string, any> = {};
      for (const r of st?.results || []) byId[String(r.id)] = r;
      for (const p of part) {
        const r = byId[String(p.id)];
        results[String(p.id)] = !st || !["completed", "failed", "killed"].includes(st.status)
          ? { ticket: String(p.id), ok: false, raison: "traitement Zendesk toujours en cours, à vérifier" }
          : r && r.success !== false && !r.errors
          ? { ticket: String(p.id), ok: true, agent_id: p.assignee_id }
          : { ticket: String(p.id), ok: false, raison: (r && (r.details || r.errors || r.error)) || st.message || "refusé par Zendesk" };
      }
    }
    const res = Object.values(results);
    return reply({ affectes: res.filter((r: any) => r.ok).length, erreurs: res.filter((r: any) => !r.ok).length, resultats: res });
  } catch (e) {
    return reply({ resultats: Object.values(results), erreur: String((e as Error).message || e) }, 502);
  }
});

// ===================== Décision sur une demande de priorisation (déplacée de zendesk-tableau le 22/12) =====================
// { action: "demande_decider", id, decision: "accepter"|"refuser", raison? } : SUPERVISION SEULEMENT (profil tdb_profil).
// Accepter ajoute le tag ticket_challenge au ticket (sans toucher aux autres tags) et une note interne qui rappelle la demande ; dans les deux cas la demande passe
// « acceptee » ou « refusee » dans la table tdb_demandes_prio (supabase/024_tdb_demandes_prio.sql). Branche à part :
// le chemin des affectations ci-dessus n'est pas concerné. Le formulaire et la liste restent dans zendesk-tableau.
// E-mail au demandeur seulement si le secret DEMANDES_MODE = « mail » (secrets RESEND_API_KEY, DEMANDES_EXPEDITEUR).

// Profil de l'appelant, pour cette action seulement : supervision exigée
async function dem_appelant(req: Request): Promise<{ email: string; supervision: boolean }> {
  const url = Deno.env.get("SUPABASE_URL");
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const anon = Deno.env.get("SUPABASE_ANON_KEY") || "";
  const u = await fetch(url + "/auth/v1/user", { headers: { Authorization: "Bearer " + token, apikey: anon } });
  if (!u.ok) return { email: "", supervision: (req.headers.get("x-cle-admin") || "").trim() !== "" }; // clé admin (déjà vérifiée)
  const email = String((await u.json().catch(() => ({}))).email || "");
  const p = await fetch(url + "/rest/v1/rpc/tdb_profil", {
    method: "POST", headers: { Authorization: "Bearer " + token, apikey: anon, "Content-Type": "application/json" }, body: "{}",
  });
  const profil = p.ok ? String(await p.json().catch(() => "n1")) : "n1";
  return { email, supervision: profil === "supervision" };
}

async function dem_table(chemin: string, init: RequestInit = {}): Promise<any> {
  const cle = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!cle) throw new Error("clé de service Supabase absente");
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/tdb_demandes_prio" + chemin, {
    ...init, headers: { apikey: cle, Authorization: "Bearer " + cle, "Content-Type": "application/json", ...((init.headers as Record<string, string>) || {}) },
  });
  if (!r.ok) {
    const t = (await r.text()).slice(0, 200);
    throw new Error(r.status === 404 ? "table tdb_demandes_prio absente : exécuter supabase/024_tdb_demandes_prio.sql" : "table tdb_demandes_prio : " + r.status + " " + t);
  }
  const txt = await r.text();
  return txt ? JSON.parse(txt) : null;
}

const dem_esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const dem_modeMail = () => (Deno.env.get("DEMANDES_MODE") || "").trim().toLowerCase() === "mail";

async function dem_mailDecision(d: any) {
  const resend = (Deno.env.get("RESEND_API_KEY") || "").trim(), de = (Deno.env.get("DEMANDES_EXPEDITEUR") || "").trim();
  if (!resend || !de) throw new Error("Envoi d'e-mails non configuré (secrets RESEND_API_KEY et DEMANDES_EXPEDITEUR)");
  const en = d.langue === "en", ok = d.statut === "acceptee", n = dem_esc(d.nom), t = "#" + d.ticket_id, raison = dem_esc(d.raison || "");
  const sujet = en
    ? (ok ? `Priority request accepted – ticket ${t}` : `Priority request not accepted – ticket ${t}`)
    : (ok ? `Demande de priorité acceptée – ticket ${t}` : `Demande de priorité non retenue – ticket ${t}`);
  const p = en
    ? [`Hello ${n},`, ok ? `Your priority request for ticket <b>${t}</b> has been accepted: the support team is now handling it as a priority.`
                        : `Your priority request for ticket <b>${t}</b> has not been accepted.`,
       ...(raison ? [(ok ? "Comment from support: " : "Reason: ") + raison] : []),
       `Thank you for your request.`]
    : [`Bonjour ${n},`, ok ? `Votre demande de priorité pour le ticket <b>${t}</b> a été acceptée : l'équipe support le traite désormais en priorité.`
                          : `Votre demande de priorité pour le ticket <b>${t}</b> n'a pas été retenue.`,
       ...(raison ? [(ok ? "Commentaire du support : " : "Raison : ") + raison] : []),
       `Merci pour votre demande.`];
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d2430;max-width:560px">` +
    `<h2 style="font-size:18px;margin:0 0 14px">${dem_esc(sujet)}</h2>` + p.map((x) => `<p style="margin:0 0 12px">${x}</p>`).join("") + `</div>`;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { Authorization: "Bearer " + resend, "Content-Type": "application/json" },
    body: JSON.stringify({ from: de, to: [d.email], subject: sujet, html, text: p.map((x) => x.replace(/<[^>]+>/g, "")).join("\n\n") }),
  });
  if (!r.ok) throw new Error("Resend " + r.status + " : " + (await r.text()).slice(0, 300));
}

// Note interne posée sur le ticket quand la demande est acceptée (texte voulu par l'utilisateur, 23/12)
function dem_note(d: any): string {
  const qui = String(d.nom || "") + (d.fonction ? " (" + d.fonction + ")" : "");
  // « Le client · M. Exemple par E-mail » : canal de réception introduit par « par » (23/12)
  const source = String(d.source || "") + (d.contact ? " · " + d.contact : "") + (d.canal ? " par " + d.canal : "");
  return "Ce ticket a été marqué comme « Prioritaire » sur demande de " + qui + ".\n\n" +
    "Urgence : " + (d.urgence || "") + (d.etendue ? " · " + d.etendue : "") + "\n" +
    "Motif : " + (d.motif || "") + "\n" +
    "Source de la demande : " + source;
}

async function actionDemandeDecider(req: Request, base: string, body: any): Promise<Response> {
  const qui = await dem_appelant(req);
  if (!qui.supervision) return reply({ erreur: "Réservé aux comptes supervision" }, 403);
  const id = String(body.id ?? ""), decision = body.decision, raison = String(body.raison ?? "").trim().slice(0, 1000);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return reply({ erreur: "Demande inconnue" }, 400);
  if (decision !== "accepter" && decision !== "refuser") return reply({ erreur: "Décision invalide (accepter ou refuser)" }, 400);
  if (decision === "refuser" && raison.length < 3) return reply({ erreur: "Indiquez la raison du refus" }, 400);
  try {
    const [d] = await dem_table("?id=eq." + id + "&select=*");
    if (!d) return reply({ erreur: "Demande introuvable (déjà effacée ?)" }, 404);
    if (d.statut !== "en_attente") return reply({ erreur: "Cette demande a déjà été traitée" }, 409);
    if (decision === "accepter") {
      // Une seule mise à jour du ticket (23/12) : ajout du tag (additional_tags garde les autres tags) et note interne
      // (commentaire privé, invisible du client) qui rappelle la demande. Écrite au nom du compte du client OAuth.
      try {
        await zcall(base, "PUT", "/api/v2/tickets/" + d.ticket_id + ".json", { ticket: {
          additional_tags: ["ticket_challenge"],
          comment: { public: false, body: dem_note(d) },
        } });
      } catch (e) {
        return reply({ erreur: "Tag non posé dans Zendesk : " + String((e as Error).message || e).slice(0, 300) }, 502);
      }
    }
    // Statut changé seulement s'il est toujours « en attente » (deux décisions en même temps : une seule passe)
    const [maj] = await dem_table("?id=eq." + id + "&statut=eq.en_attente", {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ statut: decision === "accepter" ? "acceptee" : "refusee", traite_par: qui.email || null, traite_le: new Date().toISOString(), raison: raison || null }),
    });
    if (!maj) return reply({ erreur: "Cette demande vient d'être traitée par quelqu'un d'autre" }, 409);
    if (!dem_modeMail()) return reply({ ok: true, statut: maj.statut, mail: null }); // e-mails désactivés
    let mailErreur = "";
    try { await dem_mailDecision(maj); } catch (e) { mailErreur = String((e as Error).message || e); }
    await dem_table("?id=eq." + id, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify(mailErreur ? { mail_erreur: mailErreur.slice(0, 500) } : { mail_envoye_le: new Date().toISOString(), mail_erreur: null }),
    }).catch(() => {});
    return reply({ ok: true, statut: maj.statut, mail: !mailErreur, mail_erreur: mailErreur || undefined });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e) }, 502);
  }
}
