// Rota Serverless da Vercel: POST /api/criar-pix
// Cria um pagamento PIX real no Mercado Pago usando o MP_ACCESS_TOKEN salvo nas variáveis de ambiente da Vercel.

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
        const accessToken = process.env.MP_ACCESS_TOKEN;
        if (!accessToken) {
            return res.status(500).json({ error: 'MP_ACCESS_TOKEN não configurado na Vercel' });
        }

        const body = req.body || {};
        const orderId = body.orderId;
        const rawTotal = body.total ?? body.amount;
        const total = Number(rawTotal);

        if (!orderId || !Number.isFinite(total) || total <= 0) {
            return res.status(400).json({ error: 'orderId e total válidos são obrigatórios' });
        }

        const payerInput = body.payer || {};
        const payerEmail = String(payerInput.email || body.email || 'cliente@rifapro.com.br').trim();
        const payerName = String(payerInput.name || body.name || 'Cliente').trim();
        const payerCpf = String(payerInput.cpf || body.cpf || '').replace(/\D/g, '');

        const host = req.headers['x-forwarded-host'] || req.headers.host;
        const isLocal = !host || host.includes('localhost') || host.startsWith('127.0.0.1');
        const notificationUrl = isLocal ? undefined : `https://${host}/api/webhook-mp`;

        // Alinha o vencimento do PIX com os 15 minutos da reserva no Firestore
        const expirationDate = new Date(Date.now() + 15 * 60 * 1000).toISOString();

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
            transaction_amount: Number(total.toFixed(2)),
            description: body.description || `Pedido ${orderId} - RifaPro`,
            payment_method_id: 'pix',
            external_reference: String(orderId),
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
                'X-Idempotency-Key': String(orderId)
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
        return res.status(200).json({
            paymentId: data.id,
            qrCode: txData.qr_code || '',
            qrCodeBase64: txData.qr_code_base64 || '',
            status: data.status,
            expiresAt: expirationDate
        });
    } catch (err) {
        return res.status(500).json({ error: err.message || 'Erro interno ao criar PIX' });
    }
}
