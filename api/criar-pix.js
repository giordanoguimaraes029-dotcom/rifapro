import admin from 'firebase-admin';

function getFirebaseDb() {
    if (!admin.apps.length) {
        const raw =
            process.env.FIREBASE_SERVICE_ACCOUNT ||
            process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

        if (!raw) {
            throw new Error('Variável FIREBASE_SERVICE_ACCOUNT não encontrada na Vercel.');
        }

        let serviceAccount;
        try {
            serviceAccount = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch {
            throw new Error('FIREBASE_SERVICE_ACCOUNT não é um JSON válido.');
        }

        if (typeof serviceAccount.private_key === 'string') {
            serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
        }

        if (!serviceAccount.project_id) {
            throw new Error('FIREBASE_SERVICE_ACCOUNT está sem o campo "project_id".');
        }

        admin.initializeApp({
            credential: admin.credential.cert(serviceAccount)
        });
    }

    return admin.firestore();
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Método não permitido' });
    }

    try {
        const db = getFirebaseDb();

        const accessToken = process.env.MP_ACCESS_TOKEN;
        if (!accessToken) {
            return res.status(500).json({ error: 'MP_ACCESS_TOKEN não configurado na Vercel' });
        }

        const body = req.body || {};
        const orderId = String(body.orderId || '').trim();
        if (!orderId) {
            return res.status(400).json({ error: 'orderId obrigatório' });
        }

        const orderRef = db.collection('orders').doc(orderId);
        const orderSnap = await orderRef.get();
        if (!orderSnap.exists) {
            return res.status(404).json({ error: 'Pedido não encontrado no Firestore' });
        }

        const order = orderSnap.data();
        if (order.status !== 'pendente') {
            return res.status(409).json({ error: `Pedido já está ${order.status}` });
        }

        const nowMs = Date.now();
        const expiresAtMs = Number(order.expiresAt || (nowMs + 15 * 60 * 1000));
        if (nowMs > expiresAtMs) {
            return res.status(410).json({ error: 'Reserva expirada' });
        }

        const raffleSnap = await db.collection('raffles').doc(order.raffleId).get();
        if (!raffleSnap.exists) {
            return res.status(404).json({ error: 'Campanha não encontrada' });
        }
        const raffle = raffleSnap.data();

        const cfgSnap = await db.collection('config').doc('site').get();
        const features = cfgSnap.exists ? (cfgSnap.data()?.config?.features || {}) : {};

        const quotasCount = Array.isArray(order.numbers) ? order.numbers.length : 0;
        if (quotasCount < 1) {
            return res.status(400).json({ error: 'Pedido sem cotas válidas' });
        }

        let total = quotasCount * Number(raffle.price || 0);
        if (features.packageDiscountEnabled) {
            const min = Math.max(2, Number(features.packageDiscountMin || 10));
            const pct = Math.min(90, Math.max(0, Number(features.packageDiscountPct || 0)));
            if (quotasCount >= min && pct > 0) {
                total = Number((total * ((100 - pct) / 100)).toFixed(2));
            }
        }
        total = Number(total.toFixed(2));

        if (order.mpPaymentId && order.pixQrCode) {
            return res.status(200).json({
                paymentId: order.mpPaymentId,
                qrCode: order.pixQrCode,
                qrCodeBase64: order.pixQrBase64 || '',
                status: 'pending',
                expiresAt: new Date(expiresAtMs).toISOString()
            });
        }

        const payerInput = body.payer || {};
        const payerEmail = String(payerInput.email || body.email || order.email || 'cliente@rifapro.com.br').trim();
        const payerName = String(payerInput.name || body.name || order.name || 'Cliente').trim();
        const payerCpf = String(payerInput.cpf || body.cpf || order.cpf || '').replace(/\D/g, '');

        const host = req.headers['x-forwarded-host'] || req.headers.host;
        const isLocal = !host || host.includes('localhost') || host.startsWith('127.0.0.1');
        const notificationUrl = process.env.MP_WEBHOOK_URL || (isLocal ? undefined : `https://${host}/api/webhook-mp`);
        const expirationDate = new Date(expiresAtMs).toISOString();

        const payerPayload = {
            email: payerEmail,
            first_name: payerName.split(' ')[0] || 'Cliente'
        };
        if (payerCpf.length === 11 || payerCpf.length === 14) {
            payerPayload.identification = {
                type: payerCpf.length === 11 ? 'CPF' : 'CNPJ',
                number: payerCpf
            };
        }

        const mpPayload = {
            transaction_amount: total,
            description: body.description || `${raffle.title} (${quotasCount} cotas)`,
            payment_method_id: 'pix',
            external_reference: orderId,
            date_of_expiration: expirationDate,
            payer: payerPayload
        };
        if (notificationUrl) {
            mpPayload.notification_url = notificationUrl;
        }

        const response = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${accessToken}`,
                'X-Idempotency-Key': orderId
            },
            body: JSON.stringify(mpPayload)
        });

        const data = await response.json();
        if (!response.ok) {
            return res.status(response.status).json({
                error: data.message || 'Erro ao gerar PIX no Mercado Pago',
                details: data
            });
        }

        const txData = data.point_of_interaction?.transaction_data || {};
        await orderRef.set({
            total,
            mpPaymentId: String(data.id),
            pixQrCode: txData.qr_code || '',
            pixQrBase64: txData.qr_code_base64 || ''
        }, { merge: true });

        return res.status(200).json({
            paymentId: data.id,
            qrCode: txData.qr_code || '',
            qrCodeBase64: txData.qr_code_base64 || '',
            status: data.status,
            expiresAt: expirationDate
        });
    } catch (err) {
        console.error('criar-pix error:', err);
        return res.status(500).json({ error: err.message || 'Erro interno ao criar PIX' });
    }
}
