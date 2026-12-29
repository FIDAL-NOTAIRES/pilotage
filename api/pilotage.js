// PILOTAGE — fonction serveur unique (29/12/2026).
// Tableau de pilotage du déploiement de l'IA et des outils de l'étude. Réservé à l'administrateur général.
//
// Accès : la page envoie la connexion CARNET de la personne dans l'en-tête x-pilotage-jeton. À CHAQUE appel, ce serveur
// demande à CARNET (de serveur à serveur) qui est cette personne, et ne répond que si CARNET la reconnaît comme
// administrateur général. La connexion elle-même (initiales, mot de passe, code du téléphone) est relayée à CARNET :
// PILOTAGE ne garde ni mot de passe ni code, et n'a pas besoin d'être inscrit parmi les adresses admises par CARNET.
//
//   POST /api/pilotage { action: "connexion", identifiant, mdp, code?, poste? }      (sans jeton)
//   POST /api/pilotage { action: "deconnexion" }
//   GET  /api/pilotage?action=etat                         → le plan (cadres, point de situation, calendrier) et les fiches
//   POST /api/pilotage { action: "enregistrer", sujets?: { <id>: <fiche> }, plan?: <plan> }
//                                                          → remplace la fiche de chaque sujet cité, et le plan s'il est donné
//   GET  /api/pilotage?action=lecture&cle=…                → lecture seule pour Claude, clé PILOTAGE_CLE_LECTURE (facultative)
//
// AUCUN TEXTE DE PILOTAGE N'EST DANS LE DÉPÔT : noms des sujets, objectifs, contacts, échéances et annotations sont tous
// dans la base, et ne sortent du serveur qu'après vérification de la personne. Le dépôt ne contient que du code.
// Base : table pilotage_sujet, une ligne par sujet (sa fiche entière) et une ligne « _plan » (les cadres et leur ordre, le
// point de situation, le calendrier). La table est créée au premier appel ; sql/pilotage.sql fait la même chose à la main.
// Variables Vercel : DATABASE_URL (obligatoire), PILOTAGE_CLE_LECTURE (facultative), CARNET_URL (facultative, essais).
'use strict';
const crypto = require('crypto');

const CARNET = process.env.CARNET_URL || 'https://carnet-ivory.vercel.app/api/carnet';
const TEXTES = ['o', 'm', 'f', 's', 'r', 'c', 't'];   // objectif, moyens, déjà réalisé, à réaliser, en charge, contacts, échéance
const RYTHMES = ['auto', 'stop', 'som'];
const QUI = ['vous', 'moi', 'tiers'];

let sqlInjecte = null, carnetInjecte = null, tablePrete = false;   // pour les essais
function db() {
  if (sqlInjecte) return sqlInjecte;
  const { neon } = require('@neondatabase/serverless');
  return neon(process.env.DATABASE_URL);
}
async function preparer(sql) {
  if (tablePrete) return;
  await sql`CREATE TABLE IF NOT EXISTS pilotage_sujet (
    id      text PRIMARY KEY,
    donnees jsonb NOT NULL DEFAULT '{}'::jsonb,
    maj_le  timestamptz NOT NULL DEFAULT now())`;
  tablePrete = true;
}

class Refus extends Error { constructor(code, message, extra) { super(message); this.code = code; this.extra = extra || null; } }

// Appel à CARNET, de serveur à serveur. Un refus de CARNET (401, 423…) est rendu tel quel ; une panne devient 503.
async function carnet(action, corps) {
  if (carnetInjecte) return carnetInjecte(action, corps);
  let r;
  try {
    r = await fetch(CARNET, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ action }, corps || {})), signal: AbortSignal.timeout(9000) });
  } catch (e) { throw new Refus(503, 'CARNET ne répond pas.'); }
  const d = await r.json().catch(() => ({}));
  if (r.status >= 500) throw new Refus(503, 'CARNET ne répond pas.');
  if (!r.ok) { const extra = {}; ['ferme', 'poste'].forEach(k => { if (d[k] !== undefined) extra[k] = d[k]; }); throw new Refus(r.status, d.erreur || 'Accès refusé.', extra); }
  return d;
}

// Qui appelle ? Réponse de CARNET gardée une minute par jeton (empreinte seulement), pour ne pas l'interroger à chaque clic.
const connus = new Map();
async function personne(jeton) {
  if (typeof jeton !== 'string' || jeton.length < 10 || jeton.length > 4000) throw new Refus(401, 'Connexion expirée, reconnectez-vous.');
  const cle = crypto.createHash('sha256').update(jeton).digest('hex'), vu = connus.get(cle);
  if (vu && Date.now() - vu.le < 60000) return vu.qui;
  const d = await carnet('p_moi', { jeton });
  if (d.provisoire) throw new Refus(403, 'Votre mot de passe est encore provisoire : choisissez-le d\'abord dans PLATEFORME.');
  if (d.admin_general !== true) throw new Refus(403, 'PILOTAGE est réservé à l\'administrateur général.');
  const qui = { prenom: (d.personne || {}).prenom || '', nom: (d.personne || {}).nom || '' };
  if (connus.size > 200) connus.clear();
  connus.set(cle, { le: Date.now(), qui });
  return qui;
}

function texte(v, max) { return typeof v === 'string' ? v.replace(/\u0000/g, '').trim().slice(0, max) : null; }
function jourIso(v) { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) ? v : null; }
// Ne garde d'une fiche que les champs connus, au bon format ; tout le reste est écarté.
function nettoyer(d) {
  const x = {};
  if (!d || typeof d !== 'object' || Array.isArray(d)) return x;
  const n = texte(d.n, 120); if (n) x.n = n;
  const k = texte(d.k, 40); if (k) x.k = k;
  TEXTES.forEach(k => { const t = texte(d[k], 600); if (t !== null) x[k] = t; });
  if (d.p !== undefined) { const p = Math.round(Number(d.p)); if (p >= 0 && p <= 4) x.p = p; }
  if (QUI.includes(d.q)) x.q = d.q;
  if (RYTHMES.includes(d.e)) x.e = d.e;
  if (typeof d.d === 'string' && /^\d\d\/\d\d$/.test(d.d)) x.d = d.d;
  if (Array.isArray(d.notes)) {
    const notes = d.notes.map(n => ({ j: jourIso(n && n.j), x: texte(n && n.x, 2000) })).filter(n => n.j && n.x).slice(-200);
    if (notes.length) x.notes = notes;
  }
  ['vu', 'maj'].forEach(k => { const j = jourIso(d[k]); if (j) x[k] = j; });
  return x;
}
// Le plan : les cadres dans l'ordre, chacun avec la liste de ses sujets, puis le point de situation et le calendrier.
function nettoyerPlan(d) {
  const x = { cadres: [] };
  if (!d || typeof d !== 'object' || Array.isArray(d)) return x;
  (Array.isArray(d.cadres) ? d.cadres : []).slice(0, 20).forEach(c => {
    const nom = texte(c && c.nom, 120); if (!nom) return;
    x.cadres.push({ nom, c: texte(c.c, 40) || nom, o: texte(c.o, 600) || '', m: c.m === 1 ? 1 : 0,
      sujets: (Array.isArray(c.sujets) ? c.sujets : []).filter(idValide).slice(0, 40) });
  });
  if (d.point && typeof d.point === 'object') x.point = { le: texte(d.point.le, 20) || '', texte: texte(d.point.texte, 2000) || '' };
  if (d.calendrier && typeof d.calendrier === 'object') x.calendrier = { titre: texte(d.calendrier.titre, 300) || '',
    jalons: (Array.isArray(d.calendrier.jalons) ? d.calendrier.jalons : []).slice(0, 30).map(j => ({ q: texte(j && j.q, 80) || '', e: ['ok', 'lent', 'stop', 'som'].includes(j && j.e) ? j.e : 'som',
      l: texte(j && j.l, 60) || '', t: texte(j && j.t, 200) || '', s: texte(j && j.s, 300) || '' })).filter(j => j.t) };
  return x;
}
function idValide(id) { return typeof id === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) && id.length <= 90; }

async function lire(sql) {
  const lignes = await sql`SELECT id, donnees, maj_le FROM pilotage_sujet ORDER BY id`;
  const sujets = {}; let plan = null;
  lignes.forEach(l => { const d = typeof l.donnees === 'string' ? JSON.parse(l.donnees) : (l.donnees || {}); if (l.id === '_plan') plan = d; else sujets[l.id] = d; });
  return { plan, sujets };
}
function cleLecture(recu) {
  const attendu = process.env.PILOTAGE_CLE_LECTURE || '';
  if (!attendu || typeof recu !== 'string') return false;
  const a = crypto.createHash('sha256').update(recu).digest(), b = crypto.createHash('sha256').update(attendu).digest();
  return crypto.timingSafeEqual(a, b);
}

async function traiter(req) {
  const q = req.query || {};
  const b = (req.method === 'POST' ? (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body) : null) || {};
  const action = req.method === 'GET' ? q.action : b.action;
  const jeton = req.headers['x-pilotage-jeton'];

  if (req.method === 'POST' && action === 'connexion') {
    const corps = { identifiant: texte(b.identifiant, 40) || '', mdp: typeof b.mdp === 'string' ? b.mdp.slice(0, 200) : '', deux_facteurs: true, poste: texte(b.poste, 600) || '' };
    const code = texte(b.code, 40); if (code) corps.code = code;
    const d = await carnet('p_connexion', corps);
    if (d.code_demande) return { code_demande: true };
    if (d.provisoire) throw new Refus(403, 'Votre mot de passe est encore provisoire : choisissez-le d\'abord dans PLATEFORME.');
    let qui;
    try { qui = await personne(d.jeton); }
    catch (e) { if (e instanceof Refus && e.code === 403) { try { await carnet('p_deconnexion', { jeton: d.jeton }); } catch (x) { /* sans suite */ } } throw e; }
    return { jeton: d.jeton, poste: d.poste || null, personne: qui };
  }
  if (req.method === 'GET' && action === 'lecture') {
    if (!cleLecture(q.cle || req.headers['x-pilotage-lecture'])) throw new Refus(401, 'Clé de lecture absente ou incorrecte.');
    const sql = db(); await preparer(sql);
    return await lire(sql);
  }

  const qui = await personne(jeton);
  if (req.method === 'POST' && action === 'deconnexion') {
    connus.delete(crypto.createHash('sha256').update(jeton).digest('hex'));
    try { await carnet('p_deconnexion', { jeton }); } catch (e) { /* la page efface sa connexion de toute façon */ }
    return { ok: true };
  }
  if (!process.env.DATABASE_URL && !sqlInjecte) throw new Refus(500, 'Variable DATABASE_URL absente sur Vercel.');
  const sql = db(); await preparer(sql);
  if (req.method === 'GET' && action === 'etat') return Object.assign({ personne: qui }, await lire(sql));
  if (req.method === 'POST' && action === 'enregistrer') {
    const recu = b.sujets && typeof b.sujets === 'object' && !Array.isArray(b.sujets) ? b.sujets : null;
    const ids = recu ? Object.keys(recu) : [];
    const plan = b.plan && typeof b.plan === 'object' ? nettoyerPlan(b.plan) : null;
    if ((!ids.length && !plan) || ids.length > 80) throw new Refus(400, 'Rien à enregistrer, ou trop de sujets à la fois.');
    if (!ids.every(idValide)) throw new Refus(400, 'Identifiant de sujet incorrect.');
    if (plan) {
      const jp = JSON.stringify(plan);
      await sql`INSERT INTO pilotage_sujet (id, donnees) VALUES ('_plan', ${jp}::jsonb)
                ON CONFLICT (id) DO UPDATE SET donnees = EXCLUDED.donnees, maj_le = now()`;
    }
    const propres = {};
    for (const id of ids) {
      propres[id] = nettoyer(recu[id]);
      const j = JSON.stringify(propres[id]);
      await sql`INSERT INTO pilotage_sujet (id, donnees) VALUES (${id}, ${j}::jsonb)
                ON CONFLICT (id) DO UPDATE SET donnees = EXCLUDED.donnees, maj_le = now()`;
    }
    return { ok: true, sujets: propres, plan };
  }
  throw new Refus(req.method === 'GET' || req.method === 'POST' ? 400 : 405, 'Action inconnue.');
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try { res.status(200).json(await traiter(req)); }
  catch (e) {
    if (e instanceof Refus) return res.status(e.code).json(Object.assign({ erreur: e.message }, e.extra || {}));
    console.error('[pilotage]', e);
    res.status(500).json({ erreur: 'Erreur du serveur de PILOTAGE.' });
  }
};
module.exports._injecter = (s, c) => { sqlInjecte = s; carnetInjecte = c || null; tablePrete = false; connus.clear(); };
module.exports._nettoyer = nettoyer;
module.exports._Refus = Refus;
