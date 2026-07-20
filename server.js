const express = require('express');
const cors = require('cors');
const QRCode = require('qrcode');
const { makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3002;
const AUTH_FOLDER = path.join(__dirname, 'auth_session');

// URL do sistema Qualitas que recebe as mensagens (ex: https://sistema/api/whatsapp/webhook)
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';

let sock = null;
let currentQrBase64 = null;
let connectionState = 'DISCONNECTED'; // DISCONNECTED, QRCODE, CONNECTED

// Extrai o texto de qualquer um dos formatos de mensagem que o Baileys entrega
function extrairTexto(msg) {
    const m = msg?.message;
    if (!m) return '';

    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.documentMessage?.caption ||
        m.buttonsResponseMessage?.selectedDisplayText ||
        m.listResponseMessage?.title ||
        m.templateButtonReplyMessage?.selectedDisplayText ||
        ''
    );
}

// Envia a mensagem recebida/enviada para o sistema Qualitas.
// Tem retry porque um "OK" perdido some para sempre: o sistema nunca marca o candidato como confirmado.
async function notificarSistema(payload, tentativa = 1) {
    if (!WEBHOOK_URL) return;

    try {
        const res = await fetch(WEBHOOK_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-webhook-secret': WEBHOOK_SECRET
            },
            body: JSON.stringify(payload)
        });

        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
    } catch (err) {
        console.error(`⚠️ Falha ao notificar o sistema (tentativa ${tentativa}):`, err.message);

        if (tentativa < 3) {
            setTimeout(() => notificarSistema(payload, tentativa + 1), tentativa * 2000);
        } else {
            console.error('❌ Webhook descartado após 3 tentativas:', JSON.stringify(payload));
        }
    }
}

async function startWhatsApp() {
    connectionState = 'CONNECTING';
    currentQrBase64 = null;

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);

    sock = makeWASocket({
        auth: state,
        printQRInTerminal: true,
        logger: pino({ level: 'silent' }),
        browser: ['Sistema Qualitas', 'Chrome', '120.0.0']
    });

    sock.ev.on('creds.update', saveCreds);

    // Repassa para o sistema toda mensagem trocada (recebida e enviada),
    // para montar o histórico da conversa e detectar a confirmação "OK".
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        // 'append' traz sincronização de histórico antigo; só interessa o que chega ao vivo.
        if (type !== 'notify') return;

        for (const msg of messages) {
            const jid = msg.key?.remoteJid || '';

            // Ignora grupos, status e broadcasts — só conversa individual.
            if (!jid.endsWith('@s.whatsapp.net')) continue;

            const texto = extrairTexto(msg);
            if (!texto) continue;

            await notificarSistema({
                jid,
                telefone: jid.split('@')[0],
                fromMe: !!msg.key?.fromMe,
                texto,
                messageId: msg.key?.id,
                timestamp: Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000)
            });
        }
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            connectionState = 'QRCODE';
            currentQrBase64 = await QRCode.toDataURL(qr);
            console.log('📱 Novo QR Code gerado. Pronto para escanear.');
        }

        if (connection === 'close') {
            const shouldReconnect = (lastDisconnect?.error)?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('⚠️ Conexão fechada devido a:', lastDisconnect?.error, ', Reconectando:', shouldReconnect);
            
            connectionState = 'DISCONNECTED';
            currentQrBase64 = null;

            if (shouldReconnect) {
                setTimeout(startWhatsApp, 3000);
            } else {
                console.log('❌ Sessão desconectada permanentemente (Logout). Limpando pasta de sessão.');
                if (fs.existsSync(AUTH_FOLDER)) {
                    fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
                }
                setTimeout(startWhatsApp, 2000);
            }
        } else if (connection === 'open') {
            connectionState = 'CONNECTED';
            currentQrBase64 = null;
            console.log('✅ WhatsApp Web Conectado com Sucesso!');
        }
    });
}

// Inicializa o cliente na subida do servidor
startWhatsApp();

// 1. Rota de Ping para o UptimeRobot (Evita adormecer no Render Gratuito)
app.get('/', (req, res) => {
    res.status(200).json({ status: 'OK', service: 'Qualitas WhatsApp Web Service Online', state: connectionState });
});

// 2. Rota de Status da Conexão e QR Code
app.get('/status', (req, res) => {
    res.status(200).json({
        state: connectionState,
        qrcode: currentQrBase64
    });
});

// 3. Rota para Disparo de Mensagem
app.post('/send', async (req, res) => {
    try {
        if (connectionState !== 'CONNECTED' || !sock) {
            return res.status(400).json({ success: false, error: 'O WhatsApp não está conectado no momento. Por favor escanear o QR Code.' });
        }

        const { phone, message } = req.body;
        if (!phone || !message) {
            return res.status(400).json({ success: false, error: 'Parâmetros phone e message são obrigatórios.' });
        }

        // Limpa tudo que não for número
        let cleanPhone = phone.replace(/\D/g, '');

        // Adiciona DDI 55 se não tiver
        if (!cleanPhone.startsWith('55') && cleanPhone.length <= 11) {
            cleanPhone = '55' + cleanPhone;
        }

        const jid = cleanPhone + '@s.whatsapp.net';

        const sent = await sock.sendMessage(jid, { text: message });
        console.log(`✉️ Mensagem enviada com sucesso para ${cleanPhone}`);

        return res.status(200).json({ success: true, jid, messageId: sent?.key?.id || null });
    } catch (err) {
        console.error('Erro no envio:', err);
        return res.status(500).json({ success: false, error: err.message });
    }
});

// 4. Forçar logout / desconectar
app.post('/logout', async (req, res) => {
    try {
        if (sock) {
            await sock.logout();
        }
        return res.status(200).json({ success: true, message: 'Sessão desconectada.' });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.listen(PORT, () => {
    console.log(`🚀 Microserviço WhatsApp Qualitas rodando na porta ${PORT}`);
});
