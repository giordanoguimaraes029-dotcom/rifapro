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

function toMillis(value, fallbackMs) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (value && typeof value.toMillis === 'function') return value.toMillis();
    if (value && typeof value._seconds === 'number') return value._seconds * 1000;
    if (typeof value === 'string') {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return fallbackMs;
}

function parseBody(rawBody) {
    if (!rawBody) return {};
    if (typeof rawBody === 'string') {
        try {
            return JSON.parse(rawBody);
        } catch {
            return {};
        }
    }
    return rawBody;
}

function computeServerTotal(quotasCount, raffle, features) {
    const unitPrice = Number(raffle?.price || 0);
    let total = quotasCount * unitPrice;

    if (raffle?.packageDiscountEnabled) {
        const min = Math.max(2, Number(raffle.packageDiscountMin || 10));
        const pct = Math.min(90, Math.max(0, Number(raffle.packageDiscountPct || 0)));
        if (quotasCount >= min && pct > 0) {
            total = total * ((100 - pct) / 100);
        }
        return Number(total.toFixed(2));
    }

    if (features?.packageDiscountEnabled) {
        const min = Math.max(2, Number(features.packageDiscountMin || 10));
        const pct = Math.min(90, Math.max(0, Number(features.packageDiscountPct || 0)));
        if (quotasCount >= min && pct > 0) {
            total = total * ((100 - pct) / 100);
        }
    }

    return Number(total.toFixed(2));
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

        const body = parseBody(req.body);
        const orderId = String(body.orderId || '').trim();
        if (!orderId) {
            return res.status(400).json({ error: 'orderId obrigatório' });
        }

        const orderRef = db.collection('orders').doc(orderId);
        const orderSnap = await orderRef.get();
        if (!orderSnap.exists) {
            return res.status(404).json({ error: 'Pedido não encontrado no Firestore' });
        }

        const order = orderSnap.data() || {};
        if (order.status !== 'pendente') {
            return res.status(409).json({ error: `Pedido já está ${order.status}` });
        }

        const nowMs = Date.now();
        const expiresAtMs = toMillis(order.expiresAt, nowMs + 15 * 60 * 1000);
        if (nowMs > expiresAtMs) {
            return res.status(410).json({ error: 'Reserva expirada' });
        }

        const raffleId = String(order.raffleId || '').trim();
        if (!raffleId) {
            return res.status(400).json({ error: 'Pedido sem campanha vinculada' });
        }

        const raffleSnap = await db.collection('raffles').doc(raffleId).get();
        if (!raffleSnap.exists) {
            return res.status(404).json({ error: 'Campanha não encontrada' });
        }
        const raffle = raffleSnap.data() || {};

        const cfgSnap = await db.collection('config').doc('site').get();
        const cfgData = cfgSnap.exists ? (cfgSnap.data() || {}) : {};
        const features = cfgData?.config?.features || cfgData?.features || {};

        const quotasCount = Array.isArray(order.numbers) ? order.numbers.length : 0;
        if (quotasCount < 1) {
            return res.status(400).json({ error: 'Pedido sem cotas válidas' });
        }

        const total = computeServerTotal(quotasCount, raffle, features);
        if (!Number.isFinite(total) || total <= 0) {
            return res.status(400).json({ error: 'Valor do pedido inválido para geração de PIX' });
        }

        const pixExpiresMs = toMillis(order.pixExpiresAt, 0);
        const sameTotal = Number(order.total) === total;
        if (order.mpPaymentId && order.pixQrCode && sameTotal && pixExpiresMs > nowMs + 30_000) {
            return res.status(200).json({
                paymentId: order.mpPaymentId,
                total,
                qrCode: order.pixQrCode,
                qrCodeBase64: order.pixQrBase64 || '',
                status: 'pending',
                expiresAt: new Date(pixExpiresMs).toISOString()
            });
        }

        const payerInput = body.payer || {};
        const payerEmail = String(payerInput.email || body.email || order.email || '').trim();
        const payerName = String(payerInput.name || body.name || order.name || 'Cliente').trim();
        const payerCpf = String(payerInput.cpf || body.cpf || order.cpf || '').replace(/\D/g, '');

        const host = req.headers['x-forwarded-host'] || req.headers.host;
        const isLocal = !host || String(host).includes('localhost') || String(host).startsWith('127.0.0.1');
        const notificationUrl = process.env.MP_WEBHOOK_URL || (isLocal ? undefined : `https://${host}/api/webhook-mp`);
        const expirationDate = new Date(expiresAtMs).toISOString();

        const payerPayload = {
            email: payerEmail || 'pagador@pimentasrifas.com.br',
            first_name: payerName.split(/\s+/)[0] || 'Cliente'
        };
        if (payerCpf.length === 11 || payerCpf.length === 14) {
            payerPayload.identification = {
                type: payerCpf.length === 11 ? 'CPF' : 'CNPJ',
                number: payerCpf
            };
        }

        const description = String(
            body.description || `${raffle.title || 'Rifa'} (${quotasCount} cotas)`
        ).slice(0, 230);

        const mpPayload = {
            transaction_amount: total,
            description,
            payment_method_id: 'pix',
            external_reference: orderId,
            date_of_expiration: expirationDate,
            payer: payerPayload
        };
        if (notificationUrl) {
            mpPayload.notification_url = notificationUrl;
        }

        const attempt = Number(order.pixAttempts || 0) + 1;
        const idempotencyKey = `${orderId}-${quotasCount}-${total.toFixed(2)}-v${attempt}`;

        const response = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${accessToken}`,
                'X-Idempotency-Key': idempotencyKey
            },
            body: JSON.stringify(mpPayload)
        });

        const rawText = await response.text();
        let data = {};
        try {
            data = rawText ? JSON.parse(rawText) : {};
        } catch {
            data = { message: rawText || 'Resposta inválida do Mercado Pago' };
        }

        if (!response.ok) {
            return res.status(response.status).json({
                error: data.message || 'Erro ao gerar PIX no Mercado Pago',
                cause: data.cause || undefined
            });
        }

        const txData = data.point_of_interaction?.transaction_data || {};
        const mpExpirationMs = data.date_of_expiration ? toMillis(data.date_of_expiration, expiresAtMs) : expiresAtMs;

        await orderRef.set({
            total,
            mpPaymentId: String(data.id),
            mpStatusDetail: data.status_detail || '',
            pixQrCode: txData.qr_code || '',
            pixQrBase64: txData.qr_code_base64 || '',
            pixExpiresAt: mpExpirationMs,
            pixAttempts: attempt,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        return res.status(200).json({
            paymentId: data.id,
            total,
            qrCode: txData.qr_code || '',
            qrCodeBase64: txData.qr_code_base64 || '',
            status: data.status,
            expiresAt: new Date(mpExpirationMs).toISOString()
        });
    } catch (err) {
        console.error('criar-pix error:', err);
        return res.status(500).json({ error: err.message || 'Erro interno ao criar PIX' });
    }
}
