import admin from 'firebase-admin';

function getServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT não configurada na Vercel.');
  }

  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const projectId = parsed.project_id || parsed.projectId;
  const clientEmail = parsed.client_email || parsed.clientEmail;
  let privateKey = parsed.private_key || parsed.privateKey;

  if (!projectId || !clientEmail || !privateKey) {
    throw new Error('Service account incompleta (project_id, client_email ou private_key ausentes).');
  }

  privateKey = String(privateKey).replace(/\\n/g, '\n');

  return {
    projectId,
    clientEmail,
    privateKey,
  };
}

if (!admin.apps.length) {
  const serviceAccount = getServiceAccount();
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

const db = admin.firestore();
const MAX_BATCH_OPS = 450;

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido' });
  }

  // Segurança: impede chamadas não autorizadas quando CRON_SECRET está definido
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization;
  const queryKey = req.query?.key;

  if (cronSecret && authHeader !== `Bearer ${cronSecret}` && queryKey !== cronSecret) {
    return res.status(401).json({ error: 'Não autorizado' });
  }

  try {
    const agora = Date.now();
    const snapshot = await db
      .collection('orders')
      .where('status', '==', 'pendente')
      .get();

    if (snapshot.empty) {
      return res.status(200).json({ ok: true, pedidosCancelados: 0, cotasLiberadas: 0, msg: 'Nenhum pedido pendente.' });
    }

    const expirados = snapshot.docs.filter((doc) => {
      const data = doc.data() || {};
      const exp = Number(data.expiresAt);
      return Number.isFinite(exp) && exp > 0 && exp < agora;
    });

    if (expirados.length === 0) {
      return res.status(200).json({ ok: true, pedidosCancelados: 0, cotasLiberadas: 0, msg: 'Nenhum pedido expirado.' });
    }

    let batch = db.batch();
    let opsInBatch = 0;
    let totalCotasLiberadas = 0;
    let pedidosCancelados = 0;

    async function flushIfNeeded(incomingOps) {
      if (opsInBatch + incomingOps > MAX_BATCH_OPS) {
        await batch.commit();
        batch = db.batch();
        opsInBatch = 0;
      }
    }

    for (const doc of expirados) {
      const order = doc.data() || {};
      const numbers = Array.isArray(order.numbers) ? order.numbers : [];
      const neededOps = 1 + (order.raffleId ? numbers.length : 0);

      await flushIfNeeded(neededOps);

      batch.update(doc.ref, {
        status: 'cancelado',
        expiredAt: admin.firestore.FieldValue.serverTimestamp(),
        canceledBy: 'cron-auto',
      });
      opsInBatch++;
      pedidosCancelados++;

      if (order.raffleId && numbers.length > 0) {
        for (const num of numbers) {
          const cotaRef = db
            .collection('raffles')
            .doc(String(order.raffleId))
            .collection('cotas')
            .doc(String(num));
          batch.delete(cotaRef);
          opsInBatch++;
          totalCotasLiberadas++;
        }
      }
    }

    if (opsInBatch > 0) {
      await batch.commit();
    }

    return res.status(200).json({
      ok: true,
      pedidosCancelados,
      cotasLiberadas: totalCotasLiberadas,
    });
  } catch (err) {
    console.error('Erro ao limpar expirados:', err);
    return res.status(500).json({ error: err.message || 'Erro interno ao limpar expirados' });
  }
}
