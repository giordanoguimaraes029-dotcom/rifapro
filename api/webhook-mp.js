// Rota Serverless da Vercel: POST /api/webhook-mp
// Recebe a notificação automática do Mercado Pago e atualiza o pedido no Firestore (plano Spark grátis).

import admin from 'firebase-admin';

// Inicializa o Firebase Admin uma única vez
if (!admin.apps.length) {
    const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
        ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
        : null;

    if (serviceAccount) {
        admin.initializeApp({
            credential: admin.credential.cert(serviceAccount)
        });
    }
}

export default async function handler(req, res) {
    // O Mercado Pago espera sempre resposta 200 rápida
    if (req.method !== 'POST' && req.method !== 'GET') {
        return res.status(200).send('OK');
    }

    try {
        const accessToken = process.env.MP_ACCESS_TOKEN;
        if (!accessToken || !admin.apps.length) {
            console.error('Variáveis MP_ACCESS_TOKEN ou FIREBASE_SERVICE_ACCOUNT ausentes.');
            return res.status(200).send('MISSING_ENV');
        }

        // Captura o ID do pagamento enviado no body ou query string
        const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.query?.id;
        if (!paymentId) {
            return res.status(200).send('NO_PAYMENT_ID');
        }

        // Consulta o status real do pagamento na API do Mercado Pago
        const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
            headers: {
                'Authorization': `Bearer ${accessToken}`
            }
        });
        const payment = await mpRes.json();

        // Se aprovado, atualiza o pedido correspondente no Firestore
        if (payment.status === 'approved' && payment.external_reference) {
            const db = admin.firestore();
            await db.collection('orders').doc(String(payment.external_reference)).update({
                status: 'pago',
                mpPaymentId: String(paymentId),
                paidAt: admin.firestore.FieldValue.serverTimestamp()
            });
        }

        return res.status(200).send('OK');
    } catch (err) {
        console.error('Erro no webhook Mercado Pago:', err);
        return res.status(200).send('ERROR_HANDLED');
    }
}
