import { ENV, wrap } from '../_lib/compat.js';

/**
 * functions/api/admin-tickets.js
 *
 * Point d'entrée unique et sécurisé pour toutes les actions admin liées à
 * la billetterie (créer/modifier/supprimer un événement, gérer les
 * catégories de billets, lister les billets vendus, vérifier un code à
 * l'entrée). Utilise la clé secrète Supabase (service_role) — jamais
 * exposée au navigateur — et vérifie à chaque appel le token Supabase Auth
 * (en-tête Authorization: Bearer <token>) puis que l'email est un admin.
 *
 * Variables d'environnement Cloudflare à définir :
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 *   ADMIN_EMAILS     -> emails autorisés, séparés par des virgules
 */

// Les variables Cloudflare ne sont connues qu'au moment de la requête : on les lit à la demande.
const SUPABASE_HEADERS = {
  'Content-Type': 'application/json',
  get 'apikey'() { return ENV.SUPABASE_SERVICE_ROLE_KEY; },
  get 'Authorization'() { return `Bearer ${ENV.SUPABASE_SERVICE_ROLE_KEY}`; }
};

function sbUrl(path){ return `${ENV.SUPABASE_URL}/rest/v1/${path}`; }
function sbRpcUrl(fn){ return `${ENV.SUPABASE_URL}/rest/v1/rpc/${fn}`; }

function ok(data){ return { statusCode: 200, body: JSON.stringify({ ok: true, ...data }) }; }
function fail(statusCode, error){ return { statusCode, body: JSON.stringify({ ok: false, error }) }; }

// Vérifie le token Supabase Auth (équivalent de supabaseAdmin.auth.getUser(token), sans dépendance npm)
// puis que l'utilisateur figure dans ADMIN_EMAILS.
async function verifyAdmin(event){
  const headers = event.headers || {};
  const header = headers.authorization || headers.Authorization || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if(!token) return { error: fail(401, 'Authentification requise.') };

  let user = null;
  try{
    const r = await fetch(`${ENV.SUPABASE_URL}/auth/v1/user`, {
      headers: { 'apikey': ENV.SUPABASE_SERVICE_ROLE_KEY, 'Authorization': `Bearer ${token}` }
    });
    if(!r.ok) return { error: fail(401, 'Session invalide ou expirée. Reconnecte-toi.') };
    user = await r.json();
  }catch(e){
    return { error: fail(401, 'Vérification de la session impossible.') };
  }
  if(!user || !user.email) return { error: fail(401, 'Session invalide.') };

  const admins = (ENV.ADMIN_EMAILS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
  if(!admins.length) return { error: fail(500, 'ADMIN_EMAILS n\'est pas configuré sur Cloudflare.') };
  if(!admins.includes(user.email.toLowerCase())) return { error: fail(403, 'Accès refusé.') };
  return { user };
}

function generatePartnerCode(){
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);   // aléa cryptographique (et non Math.random)
  let code = '';
  for(let i=0;i<8;i++){ code += chars[bytes[i] % chars.length]; }
  return code;
}

const handler = async (event) => {
  if (event.httpMethod !== 'POST') return fail(405, 'Méthode non autorisée');

  let body;
  try { body = JSON.parse(event.body); }
  catch (e) { return fail(400, 'Requête invalide'); }

  const { action } = body;

  const auth = await verifyAdmin(event);
  if (auth.error) return auth.error;

  try{
    switch (action){

      case 'listEvents': {
        const evRes = await fetch(sbUrl('events?select=*,ticket_tiers(*)&order=created_at.desc'), { headers: SUPABASE_HEADERS });
        if(!evRes.ok) return fail(500, "Impossible de charger les événements.");
        const rows = await evRes.json();

        // Revenu payé par événement, pour calculer la part à reverser aux partenaires.
        const paidRes = await fetch(sbUrl('tickets?paiement=eq.Payé&select=event_id,total'), { headers: SUPABASE_HEADERS });
        const paidRows = paidRes.ok ? await paidRes.json() : [];
        const revenueByEvent = {};
        for(const t of paidRows){ revenueByEvent[t.event_id] = (revenueByEvent[t.event_id]||0) + (t.total||0); }

        const events = rows.map(r => {
          const revenuPaye = revenueByEvent[r.id] || 0;
          const commissionPct = r.partner_commission_percent || 0;
          const partPartenaire = r.partner_orange_number ? Math.round(revenuPaye * (1 - commissionPct/100)) : null;
          return {
            id: r.id, name: r.name, lieu: r.lieu || '', date: r.event_date || '', heure: r.heure ? String(r.heure).slice(0,5) : '',
            description: r.description || '', photo: r.photo || null,
            partnerName: r.partner_name || '', partnerOrangeNumber: r.partner_orange_number || '', partnerCommissionPercent: commissionPct,
            partnerAccessCode: r.partner_access_code || '',
            revenuPaye, partPartenaire,
            tiers: (r.ticket_tiers||[]).map(t => ({ id:t.id, name:t.name, price:t.price, total:t.total, sold:t.sold }))
          };
        });
        return ok({ events });
      }

      case 'createEvent': {
        const { id, name, lieu, date, heure, description, photo, tiers, partnerName, partnerOrangeNumber, partnerCommissionPercent } = body;
        const evRes = await fetch(sbUrl('events'), {
          method: 'POST',
          headers: { ...SUPABASE_HEADERS, 'Prefer': 'return=representation' },
          body: JSON.stringify([{
            id, name, lieu: lieu||null, event_date: date||null, heure: heure||null, description: description||'', photo: photo||null,
            partner_name: partnerName || null, partner_orange_number: partnerOrangeNumber || null,
            partner_commission_percent: partnerCommissionPercent || 0,
            partner_access_code: generatePartnerCode()
          }])
        });
        if(!evRes.ok) return fail(500, "Impossible de créer l'événement.");

        if(Array.isArray(tiers) && tiers.length){
          const tiersRes = await fetch(sbUrl('ticket_tiers'), {
            method: 'POST',
            headers: SUPABASE_HEADERS,
            body: JSON.stringify(tiers.map(t => ({ id:t.id, event_id:id, name:t.name, price:t.price||0, total:t.total||0, sold:0 })))
          });
          if(!tiersRes.ok) return fail(500, "Événement créé, mais erreur sur les catégories de billets.");
        }
        return ok({ eventId: id });
      }

      case 'updateEvent': {
        const { eventId, name, lieu, date, heure, description, tiers, partnerName, partnerOrangeNumber, partnerCommissionPercent } = body;
        const evRes = await fetch(sbUrl(`events?id=eq.${encodeURIComponent(eventId)}`), {
          method: 'PATCH',
          headers: SUPABASE_HEADERS,
          body: JSON.stringify({
            name, lieu: lieu||null, event_date: date||null, heure: heure||null, description: description||'',
            partner_name: partnerName || null, partner_orange_number: partnerOrangeNumber || null,
            partner_commission_percent: partnerCommissionPercent || 0
          })
        });
        if(!evRes.ok) return fail(500, "Impossible de mettre à jour l'événement.");

        if(Array.isArray(tiers)){
          // Catégories existantes en base pour cet événement
          const existingRes = await fetch(sbUrl(`ticket_tiers?event_id=eq.${encodeURIComponent(eventId)}&select=id`), { headers: SUPABASE_HEADERS });
          const existing = existingRes.ok ? await existingRes.json() : [];
          const existingIds = existing.map(t=>t.id);
          const incomingIds = tiers.map(t=>t.id);

          // Upsert (insère les nouvelles, met à jour les existantes — sans jamais toucher "sold")
          for(const t of tiers){
            if(existingIds.includes(t.id)){
              await fetch(sbUrl(`ticket_tiers?id=eq.${encodeURIComponent(t.id)}`), {
                method: 'PATCH', headers: SUPABASE_HEADERS,
                body: JSON.stringify({ name:t.name, price:t.price||0, total:t.total||0 })
              });
            } else {
              await fetch(sbUrl('ticket_tiers'), {
                method: 'POST', headers: SUPABASE_HEADERS,
                body: JSON.stringify([{ id:t.id, event_id:eventId, name:t.name, price:t.price||0, total:t.total||0, sold:0 }])
              });
            }
          }
          // Supprime les catégories retirées côté admin (si aucun billet vendu dessus)
          const removedIds = existingIds.filter(id => !incomingIds.includes(id));
          const skipped = [];
          for(const rid of removedIds){
            const delRes = await fetch(sbUrl(`ticket_tiers?id=eq.${encodeURIComponent(rid)}`), { method:'DELETE', headers: SUPABASE_HEADERS });
            if(!delRes.ok) skipped.push(rid);
          }
          if(skipped.length){
            return ok({ warning: `${skipped.length} catégorie(s) non supprimée(s) car des billets ont déjà été vendus dessus.` });
          }
        }
        return ok({});
      }

      case 'deleteEvent': {
        const { eventId } = body;
        const delRes = await fetch(sbUrl(`events?id=eq.${encodeURIComponent(eventId)}`), { method:'DELETE', headers: SUPABASE_HEADERS });
        if(!delRes.ok){
          return fail(409, "Impossible de supprimer : des billets ont déjà été vendus pour cet événement.");
        }
        return ok({});
      }

      case 'uploadEventPhoto': {
        const { eventId, photo } = body;
        const res = await fetch(sbUrl(`events?id=eq.${encodeURIComponent(eventId)}`), {
          method: 'PATCH', headers: SUPABASE_HEADERS, body: JSON.stringify({ photo })
        });
        if(!res.ok) return fail(500, "Erreur lors de l'enregistrement de la photo.");
        return ok({});
      }

      case 'listTickets': {
        const res = await fetch(sbUrl('tickets?select=*,events(name),ticket_tiers(name)&order=created_at.desc'), { headers: SUPABASE_HEADERS });
        if(!res.ok) return fail(500, 'Impossible de charger les billets.');
        const rows = await res.json();
        const tickets = rows.map(r => ({
          id:r.id, ref:r.ref, code:r.code, used:r.used, usedAt:r.used_at,
          eventName:r.events?.name || '', typeBillet:r.ticket_tiers?.name || '',
          prenom:r.prenom, nom:r.nom, tel:r.tel, email:r.email,
          quantite:r.quantite, total:r.total, date:r.created_at,
          traite:r.traite, paiement:r.paiement
        }));
        return ok({ tickets });
      }

      case 'markTicketTraite': {
        const { ticketId } = body;
        const res = await fetch(sbUrl(`tickets?id=eq.${encodeURIComponent(ticketId)}`), {
          method: 'PATCH', headers: SUPABASE_HEADERS, body: JSON.stringify({ traite: true })
        });
        if(!res.ok) return fail(500, 'Erreur.');
        return ok({});
      }

      case 'deleteTicket': {
        const { ticketId } = body;
        const res = await fetch(sbUrl(`tickets?id=eq.${encodeURIComponent(ticketId)}`), { method:'DELETE', headers: SUPABASE_HEADERS });
        if(!res.ok) return fail(500, 'Erreur.');
        return ok({});
      }

      case 'checkEntryCode': {
        const { code } = body;
        const res = await fetch(sbUrl(`tickets?code=eq.${encodeURIComponent((code||'').toUpperCase())}&select=*,events(name)`), { headers: SUPABASE_HEADERS });
        if(!res.ok) return fail(500, 'Erreur de vérification.');
        const rows = await res.json();
        const ticket = rows[0];
        if(!ticket) return fail(404, `Code invalide — aucun billet ne correspond à "${code}".`);
        if(ticket.used){
          const usedDate = ticket.used_at ? new Date(ticket.used_at).toLocaleString('fr-FR') : '';
          return fail(409, `Code déjà utilisé — ${ticket.prenom} ${ticket.nom}, entré le ${usedDate}.`);
        }
        await fetch(sbUrl(`tickets?id=eq.${encodeURIComponent(ticket.id)}`), {
          method: 'PATCH', headers: SUPABASE_HEADERS,
          body: JSON.stringify({ used: true, used_at: new Date().toISOString() })
        });
        return ok({ ticket: { prenom:ticket.prenom, nom:ticket.nom, quantite:ticket.quantite, eventName: ticket.events?.name || '' } });
      }

      case 'regeneratePartnerCode': {
        const { eventId } = body;
        const newCode = generatePartnerCode();
        const res = await fetch(sbUrl(`events?id=eq.${encodeURIComponent(eventId)}`), {
          method: 'PATCH', headers: SUPABASE_HEADERS, body: JSON.stringify({ partner_access_code: newCode })
        });
        if(!res.ok) return fail(500, 'Erreur lors de la régénération du code.');
        return ok({ partnerAccessCode: newCode });
      }

      default:
        return fail(400, 'Action inconnue.');
    }
  }catch(e){
    console.error('admin-tickets error', e);
    return fail(500, 'Erreur serveur inattendue.');
  }
};

export const onRequest = wrap(handler);
