import admin from 'firebase-admin';

function getServiceAccount() {
  const raw =
    process.env.FIREBASE_SERVICE_ACCOUNT ||
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT não configurado.');
  }
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (parsed.private_key) {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }
  return parsed;
}

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(getServiceAccount()),
  });
}

const db = admin.firestore();

function isAuthorizedCron(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const authHeader = String(req.headers?.authorization || '');
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';
  return bearerToken === secret;
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido' });
  }

  if (!isAuthorizedCron(req)) {
    return res.status(401).json({ error: 'Não autorizado' });
  }

  try {
    const now = Date.now();
    const snap = await db
      .collection('orders')
      .where('status', '==', 'pendente')
      .where('expiresAt', '<', now)
      .limit(100)
      .get();

    if (snap.empty) {
      return res
        .status(200)
        .json({ liberados: 0, msg: 'Nenhum pedido expirado.' });
    }

    let liberados = 0;

    for (const doc of snap.docs) {
      const orderId = doc.id;
      const data = doc.data() || {};
      const numbers = Array.isArray(data.numbers) ? data.numbers : [];
      const raffleId = data.raffleId ? String(data.raffleId) : '';

      const quotaRefs = raffleId
        ? numbers.map((num) =>
            db
              .collection('raffles')
              .doc(raffleId)
              .collection('cotas')
              .doc(String(num))
          )
        : [];

      const updated = await db.runTransaction(async (tx) => {
        const freshOrderSnap = await tx.get(doc.ref);
        if (!freshOrderSnap.exists) return false;
        const freshOrder = freshOrderSnap.data() || {};
        if (freshOrder.status !== 'pendente') return false;
        if (
          typeof freshOrder.expiresAt === 'number' &&
          freshOrder.expiresAt >= Date.now()
        ) {
          return false;
        }

        const quotaSnaps = await Promise.all(
          quotaRefs.map((ref) => tx.get(ref))
        );

        tx.update(doc.ref, {
          status: 'cancelado',
          expiredAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        quotaRefs.forEach((quotaRef, idx) => {
          const qSnap = quotaSnaps[idx];
          if (qSnap?.exists) {
            const qData = qSnap.data() || {};
            if (qData.orderId === orderId && qData.status !== 'pago') {
              tx.delete(quotaRef);
            }
          }
        });

        return true;
      });

      if (updated) liberados++;
    }

    return res.status(200).json({
      liberados,
      msg: `${liberados} pedido(s) expirado(s) liberado(s).`,
    });
  } catch (err) {
    console.error('Erro ao liberar expirados:', err);
    return res.status(500).json({ error: err.message });
  }
}
