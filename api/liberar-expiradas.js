import admin from 'firebase-admin';

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
}

const db = admin.firestore();

export default async function handler(req, res) {
  // Opcional: proteger a rota com uma senha secreta (CRON_SECRET)
  if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Não autorizado' });
  }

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
    return res.status(200).json({ liberados: count, msg: `${count} pedido(s) expirado(s) liberado(s).` });
  } catch (err) {
    console.error('Erro ao liberar expirados:', err);
    return res.status(500).json({ error: err.message });
  }
}
