import admin from 'firebase-admin';

function getServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT não configurado.');
  const parsed = JSON.parse(raw);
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

export default async function handler(req, res) {
  try {
    const now = Date.now();
    const snap = await db
      .collection('orders')
      .where('status', '==', 'pendente')
      .where('expiresAt', '<=', now)
      .limit(100)
      .get();

    if (snap.empty) {
      return res.status(200).json({ liberados: 0, msg: 'Nenhum pedido expirado.' });
    }

    const batch = db.batch();
    let count = 0;

    snap.forEach((doc) => {
      const data = doc.data();
      batch.update(doc.ref, {
        status: 'cancelado',
        expiredAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      const numbers = Array.isArray(data.numbers) ? data.numbers : [];
      numbers.forEach((num) => {
        if (data.raffleId) {
          const cotaRef = db
            .collection('raffles')
            .doc(data.raffleId)
            .collection('cotas')
            .doc(String(num));
          batch.delete(cotaRef);
        }
      });
      count++;
    });

    await batch.commit();
    return res.status(200).json({
      liberados: count,
      msg: `${count} pedido(s) expirado(s) liberado(s).`,
    });
  } catch (err) {
    console.error('Erro ao liberar expirados:', err);
    return res.status(500).json({ error: err.message });
  }
}
