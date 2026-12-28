// Rota Serverless da Vercel: POST /api/webhook-mp
// Recebe a notificação do Mercado Pago, valida o pagamento e atualiza pedido + cotas no Firestore.

import crypto from 'crypto';
import admin from 'firebase-admin';

function parseServiceAccount(raw) {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        if (parsed.private_key) {
            parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
        }
        return parsed;
    } catch (err) {
        console.error('FIREBASE_SERVICE_ACCOUNT JSON inválido:', err.message);
        return null;
    }
}

if (!admin.apps.length) {
    const serviceAccount = parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (serviceAccount) {
        admin.initializeApp({
            credential: admin.credential.cert(serviceAccount)
        });
    }
}

function verifySignature(req, paymentId) {
    const secret = process.env.MP_WEBHOOK_SECRET;
    if (!secret) {
        // Em produção, exija o segredo configurado; em desenvolvimento local, permita teste.
        return process.env.VERCEL_ENV !== 'production';
    }

    const xSignature = req.headers['x-signature'];
    const xRequestId = req.headers['x-request-id'];
    if (!xSignature || !xRequestId || !paymentId) return false;

    const parts = Object.fromEntries(
        String(xSignature)
            .split(',')
            .map((part) => part.trim().split('='))
            .filter(([k, v]) => k && v)
    );
    if (!parts.ts || !parts.v1) return false;

    const normalizedId = /^[0-9]+$/.test(String(paymentId))
        ? String(paymentId).toLowerCase()
        : String(paymentId);

    const manifest = `id:${normalizedId};request-id:${xRequestId};ts:${parts.ts};`;
    const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');

    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(String(parts.v1).toLowerCase(), 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export default async function handler(req, res) {
    if (req.method !== 'POST' && req.method !== 'GET') {
        return res.status(200).send('OK');
    }

    try {
        const accessToken = process.env.MP_ACCESS_TOKEN;
        if (!accessToken || !admin.apps.length) {
            console.error('Variáveis MP_ACCESS_TOKEN ou FIREBASE_SERVICE_ACCOUNT ausentes.');
            return res.status(200).send('MISSING_ENV');
        }

        const topic = req.body?.type || req.query?.type || req.query?.topic;
        const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.query?.id;

        if (topic && topic !== 'payment') {
            return res.status(200).send('IGNORED_TOPIC');
        }
        if (!paymentId) {
            return res.status(200).send('NO_PAYMENT_ID');
        }

        if (!verifySignature(req, paymentId)) {
            console.warn('Assinatura HMAC do webhook inválida para paymentId:', paymentId);
            return res.status(200).send('INVALID_SIGNATURE');
        }

        const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
            headers: {
                Authorization: `Bearer ${accessToken}`
            }
        });

        if (!mpRes.ok) {
            console.error('Falha ao consultar pagamento no Mercado Pago:', mpRes.status);
            return res.status(200).send('MP_FETCH_ERROR');
        }

        const payment = await mpRes.json();
        const paymentIdStr = String(payment.id || paymentId);
        const orderId = payment.external_reference ? String(payment.external_reference) : '';

        if (!orderId) {
            return res.status(200).send('NO_EXTERNAL_REFERENCE');
        }

        if (payment.currency_id && payment.currency_id !== 'BRL') {
            console.warn('Moeda inesperada no pagamento:', payment.currency_id);
            return res.status(200).send('INVALID_CURRENCY');
        }

        const db = admin.firestore();
        const orderRef = db.collection('orders').doc(orderId);
        const paymentAuditRef = db.collection('payments').doc(paymentIdStr);
        const paidAmount = Number(payment.transaction_amount || 0);
        const mpStatus = String(payment.status || '');

        if (mpStatus === 'cancelled' || mpStatus === 'rejected' || mpStatus === 'expired') {
            await db.runTransaction(async (tx) => {
                const snap = await tx.get(orderRef);
                if (!snap.exists) return;
                const order = snap.data() || {};
                if (order.status !== 'pendente') return;

                tx.update(orderRef, {
                    status: 'cancelado',
                    mpPaymentId: paymentIdStr,
                    mpStatus,
                    cancelledAt: admin.firestore.FieldValue.serverTimestamp()
                });

                if (order.raffleId && Array.isArray(order.numbers)) {
                    for (const num of order.numbers) {
                        const quotaRef = db
                            .collection('raffles')
                            .doc(String(order.raffleId))
                            .collection('cotas')
                            .doc(String(num));
                        const qSnap = await tx.get(quotaRef);
                        if (qSnap.exists && qSnap.data()?.orderId === orderId && qSnap.data()?.status !== 'pago') {
                            tx.delete(quotaRef);
                        }
                    }
                }
            });
            return res.status(200).send('RELEASED');
        }

        if (mpStatus !== 'approved') {
            return res.status(200).send('NOT_APPROVED');
        }

        await db.runTransaction(async (tx) => {
            const [paymentSnap, orderSnap] = await Promise.all([
                tx.get(paymentAuditRef),
                tx.get(orderRef)
            ]);

            if (!orderSnap.exists) return;

            // Idempotência: se este mpPaymentId já foi processado, não reaplica.
            if (paymentSnap.exists && paymentSnap.data()?.processed === true) {
                return;
            }

            const order = orderSnap.data() || {};
            if (order.status === 'pago' && order.mpPaymentId === paymentIdStr) {
                tx.set(paymentAuditRef, {
                    orderId,
                    status: mpStatus,
                    amount: paidAmount,
                    processed: true,
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
                return;
            }

            const orderTotal = Number(order.total || 0);
            if (orderTotal > 0 && Math.abs(paidAmount - orderTotal) > 0.05) {
                console.warn(`Valor diverge no pedido ${orderId}: pago=${paidAmount}, pedido=${orderTotal}`);
                tx.set(paymentAuditRef, {
                    orderId,
                    status: mpStatus,
                    amount: paidAmount,
                    expectedAmount: orderTotal,
                    processed: false,
                    reason: 'AMOUNT_MISMATCH',
                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
                return;
            }

            const wasCancelled = order.status === 'cancelado';

            tx.update(orderRef, {
                status: 'pago',
                mpPaymentId: paymentIdStr,
                paidAmount,
                needsReview: wasCancelled,
                paidAt: admin.firestore.FieldValue.serverTimestamp()
            });

            if (order.raffleId && Array.isArray(order.numbers) && !wasCancelled) {
                for (const num of order.numbers) {
                    const quotaRef = db
                        .collection('raffles')
                        .doc(String(order.raffleId))
                        .collection('cotas')
                        .doc(String(num));
                    const qSnap = await tx.get(quotaRef);
                    if (!qSnap.exists || qSnap.data()?.orderId === orderId) {
                        tx.set(
                            quotaRef,
                            {
                                orderId,
                                status: 'pago',
                                paidAt: admin.firestore.FieldValue.serverTimestamp()
                            },
                            { merge: true }
                        );
                    }
                }
            }

            tx.set(paymentAuditRef, {
                orderId,
                status: mpStatus,
                amount: paidAmount,
                processed: true,
                needsReview: wasCancelled,
                processedAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
        });

        return res.status(200).send('OK');
    } catch (err) {
        console.error('Erro no webhook Mercado Pago:', err);
        return res.status(200).send('ERROR_HANDLED');
    }
}
