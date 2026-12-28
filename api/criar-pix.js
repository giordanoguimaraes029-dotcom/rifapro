// Rota Serverless da Vercel: POST /api/criar-pix
// Cria um pagamento PIX real no Mercado Pago usando o MP_ACCESS_TOKEN salvo nas variáveis de ambiente da Vercel.

export default async function handler(req, res) {
    // Libera CORS caso o front-end esteja em outro domínio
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

        const { orderId, total, email, name, description } = req.body || {};
        if (!orderId || !total) {
            return res.status(400).json({ error: 'orderId e total são obrigatórios' });
        }

        // Monta a URL do webhook automaticamente a partir do domínio da Vercel
        const host = req.headers.host;
        const notificationUrl = `https://${host}/api/webhook-mp`;

        const response = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${accessToken}`,
                'X-Idempotency-Key': String(orderId)
            },
            body: JSON.stringify({
                transaction_amount: Number(total),
                description: description || `Pedido ${orderId} - RifaPro`,
                payment_method_id: 'pix',
                external_reference: String(orderId),
                notification_url: notificationUrl,
                payer: {
                    email: email || 'cliente@rifapro.com.br',
                    first_name: name || 'Cliente'
                }
            })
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
            status: data.status
        });
    } catch (err) {
        return res.status(500).json({ error: err.message || 'Erro interno ao criar PIX' });
    }
}
