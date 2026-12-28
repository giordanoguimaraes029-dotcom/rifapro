import admin from 'firebase-admin';

if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();

export default async function handler(req, res) {
  // Segurança: impede que qualquer pessoa fique chamando a URL sem a senha
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization;
  const queryKey = req.query?.key;

  if (cronSecret && authHeader !== `Bearer ${cronSecret}` && queryKey !== cronSecret) {
    return res.status(401).json({ error: 'Não autorizado' });
  }

  try {
    const agora = Date.now();
    // Busca todos os pedidos com status 'pendente'
    const snapshot = await db.collection('orders')
      .where('status', '==', 'pendente')
      .get();

    if (snapshot.empty) {
      return res.status(200).json({ ok: true, liberados: 0, msg: 'Nenhum pedido pendente.' });
    }

    const expirados = snapshot.docs.filter(doc => {
      const data = doc.data();
      return data.expiresAt && Number(data.expiresAt) < agora;
    });

    if (expirados.length === 0) {
      return res.status(200).json({ ok: true, liberados: 0, msg: 'Nenhum pedido expirado.' });
    }

    const batch = db.batch();
    let totalCotasLiberadas = 0;

    for (const doc of expirados) {
      const order = doc.data();
      // 1. Marca o pedido como cancelado
      batch.update(doc.ref, {
        status: 'cancelado',
        expiredAt: admin.firestore.FieldValue.serverTimestamp(),
        canceledBy: 'cron-auto'
      });

      // 2. Apaga cada cota travada na subcoleção raffles/{raffleId}/cotas/{num}
      if (order.raffleId && Array.isArray(order.numbers)) {
        for (const num of order.numbers) {
          const cotaRef = db
            .collection('raffles')
            .doc(order.raffleId)
            .collection('cotas')
            .doc(String(num));
          batch.delete(cotaRef);
          totalCotasLiberadas++;
        }
      }
    }

    await batch.commit();

    return res.status(200).json({
      ok: true,
      pedidosCancelados: expirados.length,
      cotasLiberadas: totalCotasLiberadas
    });
  } catch (err) {
    console.error('Erro ao limpar expirados:', err);
    return res.status(500).json({ error: err.message });
  }
}
