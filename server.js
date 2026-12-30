require('dotenv').config();

// CRITICAL: Polyfill WebSocket ANTES de importar Supabase
// Supabase Realtime requiere WebSocket nativo (Node 22+) o un polyfill global
const WebSocket = require('ws');
if (!globalThis.WebSocket) {
    globalThis.WebSocket = WebSocket;
}

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const PORT = parseInt(process.env.PORT || '3000', 10);
const IS_MOCK_MODE = String(process.env.MOCK_MODE || '').toLowerCase() === 'true';
const PUBLIC_DIR = process.env.PUBLIC_DIR ? path.resolve(process.env.PUBLIC_DIR) : path.join(__dirname, 'public');

// ==========================================
// CONFIGURACIÓN DE SEGURIDAD Y ORÍGENES (CORS)
// ==========================================
const DEFAULT_PRODUCTION_ORIGINS = [
    'https://drangeltrejo.vissionsolutions.com',
    'http://drangeltrejo.vissionsolutions.com'
];
const configuredOrigins = (process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',')
    : DEFAULT_PRODUCTION_ORIGINS
)
    .map(o => o.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);

// Lista blanca de correos administrativos autorizados (defensa en profundidad frente a signups públicos en Supabase)
const DEFAULT_ALLOWED_EMAILS = ['doctortrejo@gmail.com', 'wistonlgr@gmail.com'];
const allowAnySupabaseUser = String(process.env.ALLOW_ANY_SUPABASE_USER || '').toLowerCase() === 'true';
const allowedAdminEmails = new Set(
    (process.env.ALLOWED_ADMIN_EMAILS
        ? process.env.ALLOWED_ADMIN_EMAILS.split(',')
        : DEFAULT_ALLOWED_EMAILS
    )
        .map(e => e.trim().toLowerCase())
        .filter(Boolean)
);

function normalizeOrigin(origin) {
    if (!origin || typeof origin !== 'string') return '';
    return origin.trim().replace(/\/+$/, '').toLowerCase();
}

function extractCandidateHosts(headers = {}) {
    const rawList = [headers['x-forwarded-host'], headers.host]
        .filter(Boolean)
        .flatMap(v => String(v).split(','))
        .map(h => h.trim().toLowerCase())
        .filter(Boolean);
    const out = new Set();
    for (const h of rawList) {
        out.add(h);
        out.add(h.replace(/:(80|443)$/, ''));
    }
    return Array.from(out);
}

function isOriginAllowedForRequest(originHeader, headers = {}) {
    // Peticiones sin cabecera Origin (navegación directa GET, healthchecks o webhooks servidor-a-servidor)
    if (!originHeader) return true;
    const normOrigin = normalizeOrigin(originHeader);
    if (!normOrigin || normOrigin === 'null') return false;

    // 1. Coincidencia explícita en ALLOWED_ORIGINS / dominio oficial de producción
    if (configuredOrigins.includes(normOrigin)) {
        return true;
    }

    // 2. Coincidencia estricta con Host o X-Forwarded-Host detrás de Traefik / Coolify
    const candidateHosts = extractCandidateHosts(headers);
    for (const cleanHost of candidateHosts) {
        if (normOrigin === `https://${cleanHost}` || normOrigin === `http://${cleanHost}`) {
            return true;
        }
    }

    // 3. Desarrollo local únicamente si no se fijó ALLOWED_ORIGINS estricto personalizado
    if (!process.env.ALLOWED_ORIGINS) {
        if (normOrigin === `http://localhost:${PORT}` || normOrigin === `http://127.0.0.1:${PORT}`) {
            return true;
        }
    }

    return false;
}

function getClientIp(reqOrHandshake) {
    const headers = reqOrHandshake?.headers || {};
    const xff = headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
    return reqOrHandshake?.ip || reqOrHandshake?.address || reqOrHandshake?.socket?.remoteAddress || 'unknown';
}

function logSecurityEvent(event, details = {}) {
    const ts = new Date().toISOString();
    console.warn(`[SECURITY ${ts}] ${event}`, JSON.stringify(details));
}

function timingSafeSecretMatch(provided, expected) {
    if (!provided || !expected || typeof provided !== 'string' || typeof expected !== 'string') return false;
    const bufA = Buffer.from(provided, 'utf8');
    const bufB = Buffer.from(expected, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: (origin, callback) => {
            // En Socket.IO validamos también contra host en allowRequest
            callback(null, true);
        },
        methods: ['GET', 'POST', 'OPTIONS'],
        credentials: true
    },
    allowRequest: (req, callback) => {
        const origin = req.headers.origin;
        const host = req.headers['x-forwarded-host'] || req.headers.host;
        if (!isOriginAllowedForRequest(origin, req.headers)) {
            logSecurityEvent('SOCKET_CORS_BLOCKED', { ip: getClientIp(req), origin, host });
            return callback('Origin not allowed by CORS', false);
        }
        return callback(null, true);
    }
});

// Cabeceras HTTP de seguridad
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
});

// CORS dinámico restringido al dominio del panel y ALLOWED_ORIGINS
app.use((req, res, next) => {
    const corsMiddleware = cors({
        origin: (origin, callback) => {
            if (isOriginAllowedForRequest(origin, req.headers)) {
                return callback(null, true);
            }
            logSecurityEvent('HTTP_CORS_BLOCKED', {
                ip: getClientIp(req),
                method: req.method,
                path: req.originalUrl,
                origin,
                host: req.headers.host
            });
            return callback(new Error('CORS_NOT_ALLOWED'));
        },
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Webhook-Secret', 'X-API-Key', 'apikey', 'x-client-info'],
        credentials: true
    });
    corsMiddleware(req, res, (err) => {
        if (err) {
            return res.status(403).json({ error: 'Origen no autorizado por política CORS' });
        }
        next();
    });
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(PUBLIC_DIR));

// ==========================================
// CONEXIÓN A SUPABASE (O MODO DE PRUEBA AISLADO)
// ==========================================
const supabaseUrl = IS_MOCK_MODE ? '' : (process.env.SUPABASE_URL || '');
const supabaseKey = IS_MOCK_MODE ? '' : (process.env.SUPABASE_KEY || '');
const supabaseAnonKey = IS_MOCK_MODE ? '' : (process.env.SUPABASE_ANON_KEY || '');

const supabase = (!IS_MOCK_MODE && supabaseUrl && supabaseKey)
    ? createClient(supabaseUrl, supabaseKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        realtime: { transport: WebSocket }
    })
    : null;

// Cliente separado sin estado exclusivamente para validar tokens de usuario (nunca muta el cliente service_role)
const supabaseAuthVerifier = (!IS_MOCK_MODE && supabaseUrl && (supabaseAnonKey || supabaseKey))
    ? createClient(supabaseUrl, supabaseAnonKey || supabaseKey, {
        auth: { persistSession: false, autoRefreshToken: false }
    })
    : null;

// ==========================================
// MODO AMBIENTE DE PRUEBA (MOCK_MODE=true, SIN PACIENTES REALES)
// Compatible con cualquier public/index.html (emula Supabase Auth local)
// ==========================================
let mockBotConfig = {
    id: 1,
    is_active: true,
    saturday_enabled: false,
    saturday_start: '08:00',
    saturday_end: '13:00',
    saturday_mode: 'all',
    saturday_specific_dates: [],
    saturday_consultation_type: 'both'
};

function buildMockJwt(email = 'demo@drtrejo.mock') {
    const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const exp = Math.floor(Date.now() / 1000) + 86400;
    const header = b64url({ alg: 'HS256', typ: 'JWT' });
    const payload = b64url({
        sub: '00000000-0000-4000-8000-000000000001',
        email,
        aud: 'authenticated',
        role: 'authenticated',
        iss: 'mock-supabase-local',
        exp
    });
    const sig = crypto.createHash('sha256').update(`${header}.${payload}.mock-local-secret`).digest('base64url');
    return { token: `${header}.${payload}.${sig}`, exp };
}

function buildMockUser(email = 'demo@drtrejo.mock') {
    return {
        id: '00000000-0000-4000-8000-000000000001',
        aud: 'authenticated',
        role: 'authenticated',
        email,
        email_confirmed_at: new Date().toISOString(),
        app_metadata: { provider: 'email', providers: ['email'] },
        user_metadata: {},
        created_at: '2026-12-30T00:00:00.000Z'
    };
}

if (IS_MOCK_MODE) {
    // Emulador local de Supabase GoTrue (/auth/v1/*) para probar paneles nuevos sin tocar Supabase real
    app.post('/auth/v1/token', (req, res) => {
        const email = (req.body?.email || 'demo@drtrejo.mock').toString().trim().toLowerCase();
        const { token, exp } = buildMockJwt(email);
        res.json({
            access_token: token,
            token_type: 'bearer',
            expires_in: 86400,
            expires_at: exp,
            refresh_token: 'mock-refresh-token',
            user: buildMockUser(email)
        });
    });
    app.get('/auth/v1/user', (req, res) => {
        const auth = req.headers.authorization || '';
        if (!auth.startsWith('Bearer ')) return res.status(401).json({ message: 'Missing token' });
        res.json(buildMockUser('demo@drtrejo.mock'));
    });
    app.put('/auth/v1/user', (req, res) => res.json(buildMockUser('demo@drtrejo.mock')));
    app.post('/auth/v1/recover', (req, res) => res.json({}));
    app.post('/auth/v1/logout', (req, res) => res.status(204).end());
}

// ==========================================
// VALIDACIÓN DE SESIÓN SUPABASE (HTTP + SOCKET.IO) CON CACHÉ CORTO
// ==========================================
const TOKEN_CACHE_TTL_MS = 60 * 1000;
const TOKEN_CACHE_MAX_SIZE = 200;
const verifiedTokenCache = new Map(); // sha256(token) -> { user, expiresAtMs }

function extractBearerToken(headerValue) {
    if (!headerValue || typeof headerValue !== 'string') return '';
    const trimmed = headerValue.trim();
    if (/^Bearer\s+/i.test(trimmed)) {
        return trimmed.replace(/^Bearer\s+/i, '').trim();
    }
    return '';
}

function getJwtExpMs(token) {
    try {
        const parts = token.split('.');
        if (parts.length !== 3) return null;
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (typeof payload.exp === 'number') return payload.exp * 1000;
    } catch (e) {}
    return null;
}

async function verifyUserToken(rawToken) {
    const token = (rawToken || '').toString().trim();
    if (!token) {
        return { ok: false, status: 401, error: 'No autenticado: falta token de sesión' };
    }

    if (IS_MOCK_MODE) {
        if (token === 'mock-session-token' || token.split('.').length === 3) {
            return { ok: true, user: buildMockUser('demo@drtrejo.mock') };
        }
        return { ok: false, status: 401, error: 'Token de prueba inválido' };
    }

    if (!supabaseAuthVerifier) {
        return { ok: false, status: 503, error: 'Autenticación de Supabase no configurada en el servidor' };
    }

    const nowMs = Date.now();
    const jwtExpMs = getJwtExpMs(token);
    if (jwtExpMs !== null && jwtExpMs <= nowMs) {
        return { ok: false, status: 401, error: 'Sesión expirada. Inicie sesión nuevamente.' };
    }

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const cached = verifiedTokenCache.get(tokenHash);
    if (cached && cached.expiresAtMs > nowMs) {
        return { ok: true, user: cached.user };
    }
    if (cached) verifiedTokenCache.delete(tokenHash);

    try {
        const { data, error } = await supabaseAuthVerifier.auth.getUser(token);
        if (error || !data || !data.user) {
            return { ok: false, status: 401, error: 'Token de sesión inválido o expirado' };
        }

        const emailLow = (data.user.email || '').toLowerCase().trim();
        if (!allowAnySupabaseUser && allowedAdminEmails.size > 0 && !allowedAdminEmails.has(emailLow)) {
            return {
                ok: false,
                status: 403,
                error: 'Acceso denegado: este usuario no está autorizado en el panel',
                unauthorizedEmail: emailLow
            };
        }

        const cacheUntil = jwtExpMs !== null
            ? Math.min(nowMs + TOKEN_CACHE_TTL_MS, jwtExpMs)
            : (nowMs + TOKEN_CACHE_TTL_MS);

        if (verifiedTokenCache.size >= TOKEN_CACHE_MAX_SIZE) {
            const oldestKey = verifiedTokenCache.keys().next().value;
            if (oldestKey) verifiedTokenCache.delete(oldestKey);
        }
        verifiedTokenCache.set(tokenHash, { user: data.user, expiresAtMs: cacheUntil });
        return { ok: true, user: data.user };
    } catch (err) {
        return { ok: false, status: 401, error: 'No se pudo verificar la sesión' };
    }
}

function hasValidBotSecret(req) {
    const secret = (process.env.WEBHOOK_SECRET || '').trim();
    if (!secret) return { configured: false, valid: false };
    const fromBearer = extractBearerToken(req.headers.authorization);
    const fromHeader = (req.headers['x-webhook-secret'] || req.headers['x-api-key'] || '').toString().trim();
    const candidate = fromHeader || fromBearer;
    return {
        configured: true,
        valid: Boolean(candidate && timingSafeSecretMatch(candidate, secret))
    };
}

async function requireAuth(req, res, next) {
    const token = extractBearerToken(req.headers.authorization);
    const check = await verifyUserToken(token);
    if (!check.ok) {
        logSecurityEvent('API_UNAUTHORIZED', {
            ip: getClientIp(req),
            method: req.method,
            path: req.originalUrl,
            status: check.status,
            email: check.unauthorizedEmail || undefined
        });
        return res.status(check.status || 401).json({ error: check.error });
    }
    req.user = check.user;
    next();
}

async function requireAuthOrBotSecret(req, res, next) {
    const botCheck = hasValidBotSecret(req);
    if (botCheck.configured && botCheck.valid) {
        req.isBotClient = true;
        return next();
    }
    return requireAuth(req, res, next);
}

function requireWebhookSecret(req, res, next) {
    const botCheck = hasValidBotSecret(req);
    if (!botCheck.configured) {
        logSecurityEvent('WEBHOOK_REJECTED_NO_SECRET_CONFIGURED', {
            ip: getClientIp(req),
            path: req.originalUrl
        });
        return res.status(503).json({ error: 'WEBHOOK_SECRET no está configurado en el servidor (acceso bloqueado por seguridad)' });
    }
    if (!botCheck.valid) {
        logSecurityEvent('WEBHOOK_UNAUTHORIZED', {
            ip: getClientIp(req),
            path: req.originalUrl
        });
        return res.status(401).json({ error: 'No autorizado' });
    }
    next();
}

// ==========================================
// CACHE EN MEMORIA + PARCHES INCREMENTALES
// ==========================================
const LEAD_SELECT_COLUMNS = 'id,phone_number,status,created_at,updated_at,Ultima_Interaccion,Alerta_Quincena,Fuente,Conversacion_Abierta,Nombre,Ciudad,Motivo_Consulta,Temperatura,Resumen,Dia_Cita,Hora_Cita,Notas,Fecha_Seguimiento,Tipo_Alerta,Estado_Alerta,bot_is_typing,requiere_asistencia_humana,chat_history';

const leadsCacheMap = new Map();
let leadsCacheLoaded = false;
let leadsLoadPromise = null;
let lastLeadsErrorAt = 0;

let bloqueosCache = [];
let bloqueosCacheLoaded = false;
let bloqueosLoadPromise = null;

function seedMockDataIfNeeded() {
    if (!IS_MOCK_MODE || leadsCacheLoaded) return;
    const nowIso = new Date().toISOString();
    const fakeLeads = [
        {
            id: 'mock-lead-1',
            phone_number: '584121112233',
            Nombre: 'Paciente Demo Maracay (Prueba)',
            Ciudad: 'Maracay',
            Fuente: 'Instagram Ads',
            Tipo_Alerta: 'VENTA',
            Motivo_Consulta: 'Evaluación várices en pierna derecha',
            Temperatura: 'caliente',
            Resumen: 'Paciente de prueba en ambiente aislado (sin datos reales).',
            Dia_Cita: '2027-01-11',
            Hora_Cita: '09:00',
            Conversacion_Abierta: false,
            Estado_Alerta: 'PENDIENTE',
            Fecha_Seguimiento: '2027-01-15',
            Ultima_Interaccion: nowIso,
            created_at: nowIso,
            requiere_asistencia_humana: '',
            _chat_len: 6,
            _chat_user_len: 3
        },
        {
            id: 'mock-lead-2',
            phone_number: '584149998877',
            Nombre: 'María Ejemplo (Jornada Valencia)',
            Ciudad: 'San Diego, Valencia',
            Fuente: 'Instagram Ads - Valencia',
            Tipo_Alerta: 'JORNADA_VALENCIA',
            Motivo_Consulta: 'Dolor y pesadez venosa',
            Temperatura: 'caliente',
            Resumen: 'Agendada en Clínica Docente Los Jarales (San Diego) lunes 1 feb 2:00 pm.',
            Dia_Cita: '2027-02-01',
            Hora_Cita: '14:00',
            Conversacion_Abierta: false,
            Estado_Alerta: 'PENDIENTE',
            Fecha_Seguimiento: '2027-01-15',
            Ultima_Interaccion: nowIso,
            created_at: nowIso,
            requiere_asistencia_humana: '',
            _chat_len: 8,
            _chat_user_len: 4
        },
        {
            id: 'mock-lead-3',
            phone_number: '584245556677',
            Nombre: 'Carlos Prueba (Asesoría Online)',
            Ciudad: 'Mérida',
            Fuente: 'Facebook Ads',
            Tipo_Alerta: 'FUERA_MARACAY',
            Motivo_Consulta: 'Consulta online por insuficiencia venosa',
            Temperatura: 'caliente',
            Resumen: 'Solicitó asesoría online de $50 BCV.',
            Dia_Cita: '2027-01-14',
            Hora_Cita: '16:00',
            Conversacion_Abierta: false,
            Estado_Alerta: 'PENDIENTE',
            Fecha_Seguimiento: '2027-01-15',
            Ultima_Interaccion: nowIso,
            created_at: nowIso,
            requiere_asistencia_humana: 'Validar comprobante de pago enviado por imagen',
            _chat_len: 5,
            _chat_user_len: 3
        },
        {
            id: 'mock-lead-4',
            phone_number: '584127770011',
            Nombre: 'Elena Ficticia (Caracas)',
            Ciudad: 'Caracas',
            Fuente: 'Campaña Caracas',
            Tipo_Alerta: 'JORNADA_CARACAS',
            Motivo_Consulta: 'Arañitas vasculares',
            Temperatura: 'tibio',
            Resumen: 'En lista prioritaria para próxima jornada en Caracas.',
            Dia_Cita: '',
            Hora_Cita: '',
            Conversacion_Abierta: false,
            Estado_Alerta: 'PENDIENTE',
            Fecha_Seguimiento: '2027-01-15',
            Ultima_Interaccion: nowIso,
            created_at: nowIso,
            requiere_asistencia_humana: '',
            _chat_len: 4,
            _chat_user_len: 2
        }
    ];
    for (const r of fakeLeads) leadsCacheMap.set(r.id, r);
    leadsCacheLoaded = true;

    bloqueosCache = [
        { id: 'mock-blk-1', tipo: 'dia', fecha: '2027-01-04', hora: 'TODO EL DIA', motivo: 'Vacaciones (Demo)', created_at: nowIso },
        { id: 'mock-blk-2', tipo: 'dia', fecha: '2027-01-05', hora: 'TODO EL DIA', motivo: 'Vacaciones (Demo)', created_at: nowIso },
        { id: 'mock-blk-3', tipo: 'hora', fecha: '2027-01-11', hora: '11:00', motivo: 'Reunión Médica (Demo)', created_at: nowIso }
    ];
    bloqueosCacheLoaded = true;
}

if (IS_MOCK_MODE) {
    seedMockDataIfNeeded();
}

function isLeadExcluded(r) {
    if (!r) return true;
    const tempLow = (r.Temperatura || '').toLowerCase().trim();
    const alertUp = (r.Estado_Alerta || '').toUpperCase().trim();
    return tempLow === 'eliminado' || alertUp === 'ELIMINADO';
}

function compactLeadRow(r, prevRow = null) {
    const compact = { ...(prevRow || {}), ...r };
    if (r.chat_history !== undefined) {
        let hist = r.chat_history;
        if (typeof hist === 'string') { try { hist = JSON.parse(hist); } catch (e) { hist = []; } }
        const arr = Array.isArray(hist) ? hist : [];
        compact._chat_len = arr.length;
        compact._chat_user_len = arr.filter(m => m && m.role === 'user').length;
    } else if (prevRow) {
        compact._chat_len = typeof prevRow._chat_len === 'number' ? prevRow._chat_len : 0;
        compact._chat_user_len = typeof prevRow._chat_user_len === 'number' ? prevRow._chat_user_len : 0;
    } else {
        compact._chat_len = typeof compact._chat_len === 'number' ? compact._chat_len : 0;
        compact._chat_user_len = typeof compact._chat_user_len === 'number' ? compact._chat_user_len : 0;
    }
    delete compact.chat_history;
    return compact;
}

function getSortedCachedLeads() {
    return Array.from(leadsCacheMap.values()).sort((a, b) => {
        const ta = a.Ultima_Interaccion ? new Date(a.Ultima_Interaccion).getTime() : 0;
        const tb = b.Ultima_Interaccion ? new Date(b.Ultima_Interaccion).getTime() : 0;
        return tb - ta;
    });
}

function applyLeadChangeToCache(row, eventType = 'UPDATE') {
    if (!leadsCacheLoaded || !row) return false;
    const id = row.id;
    if (!id) return false;
    if (eventType === 'DELETE' || isLeadExcluded(row)) {
        return leadsCacheMap.delete(id);
    }
    const prev = leadsCacheMap.get(id) || null;
    leadsCacheMap.set(id, compactLeadRow(row, prev));
    return true;
}

async function fetchAllActiveLeads(forceRefresh = false) {
    if (IS_MOCK_MODE) {
        seedMockDataIfNeeded();
        return getSortedCachedLeads();
    }
    if (!supabase) return [];
    if (leadsCacheLoaded && !forceRefresh) {
        return getSortedCachedLeads();
    }
    if (!forceRefresh && lastLeadsErrorAt && (Date.now() - lastLeadsErrorAt) < 30000) {
        throw new Error('Supabase temporalmente restringido o no disponible (reintentando en breve)');
    }
    if (leadsLoadPromise) return leadsLoadPromise;

    leadsLoadPromise = (async () => {
        try {
            const freshMap = new Map();
            const pageSize = 1000;
            let from = 0;
            while (true) {
                const { data, error } = await supabase
                    .from('leads')
                    .select(LEAD_SELECT_COLUMNS)
                    .order('Ultima_Interaccion', { ascending: false })
                    .range(from, from + pageSize - 1);
                if (error) throw error;
                if (!data || data.length === 0) break;
                for (const r of data) {
                    if (isLeadExcluded(r)) continue;
                    freshMap.set(r.id, compactLeadRow(r));
                }
                if (data.length < pageSize) break;
                from += pageSize;
            }
            leadsCacheMap.clear();
            for (const [k, v] of freshMap.entries()) leadsCacheMap.set(k, v);
            leadsCacheLoaded = true;
            lastLeadsErrorAt = 0;
            return getSortedCachedLeads();
        } catch (err) {
            lastLeadsErrorAt = Date.now();
            throw err;
        } finally {
            leadsLoadPromise = null;
        }
    })();

    return leadsLoadPromise;
}

async function fetchAllBloqueos(forceRefresh = false) {
    if (IS_MOCK_MODE) {
        seedMockDataIfNeeded();
        return bloqueosCache;
    }
    if (!supabase) return [];
    if (bloqueosCacheLoaded && !forceRefresh) return bloqueosCache;
    if (bloqueosLoadPromise) return bloqueosLoadPromise;

    bloqueosLoadPromise = (async () => {
        try {
            const { data, error } = await supabase
                .from('agenda_bloqueos')
                .select('*')
                .order('created_at', { ascending: false });
            if (error) throw error;
            bloqueosCache = data || [];
            bloqueosCacheLoaded = true;
            return bloqueosCache;
        } finally {
            bloqueosLoadPromise = null;
        }
    })();

    return bloqueosLoadPromise;
}

function broadcastData() {
    if ((!supabase && !IS_MOCK_MODE) || !leadsCacheLoaded) return;
    if (io.engine.clientsCount === 0) return;
    io.emit('actualizacion_completa', getSortedCachedLeads());
}

let _broadcastTimer = null;
function debouncedBroadcast() {
    if (io.engine.clientsCount === 0) return;
    if (_broadcastTimer) clearTimeout(_broadcastTimer);
    _broadcastTimer = setTimeout(() => {
        broadcastData();
    }, 1500);
}

function calcularAlertaQuincena() {
    const ahora = new Date();
    const dia = ahora.getDate();
    let mes = ahora.getMonth();
    let anio = ahora.getFullYear();
    let fechaAlerta = new Date();

    if (dia < 15) {
        fechaAlerta = new Date(anio, mes, 15, 9, 0, 0);
    } else if (dia >= 15 && dia < 30) {
        fechaAlerta = new Date(anio, mes, 30, 9, 0, 0);
    } else {
        if (mes === 11) { mes = 0; anio++; } else { mes++; }
        fechaAlerta = new Date(anio, mes, 15, 9, 0, 0);
    }
    return fechaAlerta;
}

// ==========================================
// VALIDACIÓN DE CONFLICTOS DE HORARIO Y BLOQUEOS EN SERVIDOR
// (Evita doble agendamiento accidental o agendar sobre un día/hora bloqueada)
// ==========================================
function normalizeCanonicalSlotHour(rawHora) {
    if (!rawHora || typeof rawHora !== 'string') return null;
    const str = rawHora.toLowerCase().replace(/\./g, '').trim();
    if (!str) return null;
    if (str.includes('todo el dia') || str.includes('toda la semana') || str.includes('vacaciones') || str.includes('bloqueado')) {
        return 'FULL_DAY';
    }
    const isPM = str.includes('pm') || str.includes('tarde') || str.includes('noche');
    const isAM = str.includes('am') || str.includes('manana') || str.includes('mañana');
    const clean = str.replace(/(am|pm|tarde|noche|mañana|manana)/g, '').trim();
    const parts = clean.split(':');
    if (!parts.length) return null;
    let h = parseInt(parts[0], 10);
    if (isNaN(h)) return null;
    if (isPM && h < 12) h += 12;
    else if (isAM && h === 12) h = 0;
    if (h < 0 || h > 23) return null;
    return `${String(h).padStart(2, '0')}:00`;
}

function getTodayCaracasStr() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Caracas',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
}

async function checkAppointmentConflict({ id = null, Dia_Cita, Hora_Cita, Temperatura, Estado_Alerta }) {
    const dia = (Dia_Cita || '').toString().trim();
    const horaRaw = (Hora_Cita || '').toString().trim();
    if (!dia || !horaRaw || !/^\d{4}-\d{2}-\d{2}$/.test(dia)) return null;

    const tempLow = (Temperatura || '').toString().toLowerCase().trim();
    const estUp = (Estado_Alerta || '').toString().toUpperCase().trim();
    if (tempLow === 'eliminado' || tempLow === 'bloqueo' || estUp === 'ELIMINADO') return null;

    const slot = normalizeCanonicalSlotHour(horaRaw);
    if (!slot || slot === 'FULL_DAY') return null;

    // No bloquear edición de notas en citas históricas ya pasadas
    const todayCaracas = getTodayCaracasStr();
    if (dia < todayCaracas) return null;

    const [allLeads, allBloqueos] = await Promise.all([
        fetchAllActiveLeads(),
        fetchAllBloqueos()
    ]);

    // Si es una edición del mismo paciente y NO cambió ni su día ni su hora, permitir guardar notas/alertas
    if (id) {
        const existingSelf = allLeads.find(l => String(l.id) === String(id));
        if (existingSelf) {
            const prevDia = (existingSelf.Dia_Cita || '').toString().trim();
            const prevSlot = normalizeCanonicalSlotHour(existingSelf.Hora_Cita || '');
            if (prevDia === dia && prevSlot === slot) {
                return null;
            }
        }
    }

    // 1. Comprobar contra agenda_bloqueos
    for (const blk of allBloqueos) {
        const bFecha = (blk.fecha || '').toString().trim();
        if (bFecha !== dia) continue;
        const bTipo = (blk.tipo || '').toLowerCase();
        const bSlot = normalizeCanonicalSlotHour(blk.hora || '');
        if (bTipo === 'dia' || bTipo === 'semana' || bSlot === 'FULL_DAY') {
            return {
                conflictType: 'bloqueo_dia',
                message: `El día ${dia} está bloqueado completo en la agenda (${blk.motivo || 'Agenda Bloqueada'}).`
            };
        }
        if (bSlot === slot) {
            return {
                conflictType: 'bloqueo_hora',
                message: `El horario ${dia} a las ${slot} está bloqueado (${blk.motivo || 'Horario Bloqueado'}).`
            };
        }
    }

    // 2. Comprobar contra otras citas activas en leads
    for (const other of allLeads) {
        if (id && String(other.id) === String(id)) continue;
        if (isLeadExcluded(other)) continue;
        const oTemp = (other.Temperatura || '').toLowerCase().trim();
        const oDia = (other.Dia_Cita || '').toString().trim();
        if (oDia !== dia) continue;
        const oSlot = normalizeCanonicalSlotHour(other.Hora_Cita || '');
        if (oTemp === 'bloqueo' && oSlot === 'FULL_DAY') {
            return {
                conflictType: 'bloqueo_dia',
                message: `El día ${dia} tiene un bloqueo registrado (${other.Nombre || 'Bloqueado'}).`
            };
        }
        if (oSlot === slot) {
            const who = (other.Nombre || other.phone_number || 'Otro paciente').toString().trim();
            return {
                conflictType: 'cita_ocupada',
                message: `Ya existe otra cita registrada el ${dia} a las ${slot} (${who}).`
            };
        }
    }

    return null;
}

// ==========================================
// RUTAS PÚBLICAS MÍNIMAS (/api/config y /api/health)
// ==========================================
app.get('/api/config', (req, res) => {
    if (IS_MOCK_MODE) {
        const originUrl = `${req.protocol}://${req.get('host')}`;
        return res.json({
            SUPABASE_URL: originUrl,
            SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6Im1vY2stc3VwYWJhc2UifQ.mock',
            MOCK_MODE: true
        });
    }
    res.json({
        SUPABASE_URL: process.env.SUPABASE_URL || '',
        SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY || ''
    });
});

app.get('/api/health', (req, res) => {
    res.json({ status: 'online', mock: IS_MOCK_MODE });
});

// Endpoint para que n8n (con WEBHOOK_SECRET) o un administrador autenticado consulte si el bot debe responder
app.get('/api/bot-status', requireAuthOrBotSecret, async (req, res) => {
    try {
        if (IS_MOCK_MODE) {
            return res.json({ active: mockBotConfig.is_active });
        }
        const phone = req.query.phone;
        const { data: config } = await supabase.from('bot_config').select('is_active').eq('id', 1).single();
        let botActivo = config ? config.is_active : true;

        if (botActivo && phone) {
            const phoneStr = String(phone).replace(/[^0-9]/g, '');
            if (phoneStr) {
                const { data: lead } = await supabase.from('leads').select('Conversacion_Abierta').ilike('phone_number', `%${phoneStr}%`).single();
                if (lead && lead.Conversacion_Abierta === true) {
                    botActivo = false;
                }
            }
        }

        res.json({ active: botActivo });
    } catch (error) {
        console.error('Error en bot-status:', error);
        res.json({ active: true });
    }
});

// ==========================================
// BARRERA POR DEFECTO EN TODAS LAS DEMÁS RUTAS /api/*
// ==========================================
app.use('/api', (req, res, next) => {
    if (req.path === '/config' || req.path === '/health' || req.path === '/bot-status') {
        return next();
    }
    return requireAuth(req, res, next);
});

app.get('/api/status', async (req, res) => {
    let dbStatus = IS_MOCK_MODE ? 'mock_memory' : 'disconnected';
    if (supabase) {
        const { error } = await supabase.from('bot_config').select('id').limit(1);
        dbStatus = error ? 'error' : 'connected';
    }
    res.json({ status: 'online', db: dbStatus, clients: io.engine.clientsCount, user: req.user?.email });
});

app.post('/api/toggle-bot', async (req, res) => {
    try {
        const newState = Boolean(req.body.active);
        if (IS_MOCK_MODE) {
            mockBotConfig.is_active = newState;
        } else {
            const { error } = await supabase.from('bot_config').upsert({ id: 1, is_active: newState });
            if (error) throw error;
        }
        io.emit('bot_status_changed', newState);
        res.json({ success: true, active: newState });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/bot-status-global', async (req, res) => {
    try {
        if (IS_MOCK_MODE) return res.json({ active: mockBotConfig.is_active });
        const { data: config } = await supabase.from('bot_config').select('is_active').eq('id', 1).single();
        res.json({ active: config ? config.is_active : true });
    } catch (error) {
        res.json({ active: true });
    }
});

app.get('/api/bot-config-global', async (req, res) => {
    try {
        const config = IS_MOCK_MODE
            ? mockBotConfig
            : (await supabase.from('bot_config').select('*').eq('id', 1).single()).data;
        res.json({
            active: config ? config.is_active : true,
            saturday_enabled: config ? config.saturday_enabled : false,
            saturday_start: config ? config.saturday_start : '08:00',
            saturday_end: config ? config.saturday_end : '13:00',
            saturday_mode: config ? config.saturday_mode : 'all',
            saturday_specific_dates: config ? config.saturday_specific_dates : [],
            saturday_consultation_type: config ? config.saturday_consultation_type : 'both'
        });
    } catch (error) {
        res.json({ active: true, saturday_enabled: false });
    }
});

app.post('/api/bot-config', async (req, res) => {
    try {
        const { saturday_enabled, saturday_start, saturday_end, saturday_mode, saturday_specific_dates, saturday_consultation_type } = req.body;
        if (IS_MOCK_MODE) {
            mockBotConfig = {
                ...mockBotConfig,
                saturday_enabled,
                saturday_start,
                saturday_end,
                saturday_mode,
                saturday_specific_dates,
                saturday_consultation_type
            };
        } else {
            const { error } = await supabase.from('bot_config').upsert({
                id: 1,
                saturday_enabled,
                saturday_start,
                saturday_end,
                saturday_mode,
                saturday_specific_dates,
                saturday_consultation_type
            });
            if (error) throw error;
        }
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/data', async (req, res) => {
    try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const data = await fetchAllActiveLeads(force);
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// WEBHOOK para n8n (FAIL-CLOSED: exige WEBHOOK_SECRET válido siempre)
app.post('/webhook/n8n', requireWebhookSecret, async (req, res) => {
    try {
        const data = req.body;

        if (data && data.Telefono) {
            if (String(data.Telefono).includes('@g.us')) {
                return res.status(200).json({ message: 'Mensajes de grupos (@g.us) ignorados por el sistema' });
            }

            let phoneStr = String(data.Telefono).replace(/[^0-9]/g, '');
            if (!phoneStr) return res.status(400).json({ error: 'No phone' });
            if (phoneStr.startsWith('0') && phoneStr.length === 11) phoneStr = '58' + phoneStr.substring(1);
            if (phoneStr.startsWith('580') && phoneStr.length === 13) phoneStr = '58' + phoneStr.substring(3);

            let fuente = 'organico';
            if (data.Fuente && !String(data.Fuente).includes('{{')) {
                fuente = String(data.Fuente).toLowerCase();
            } else if (data.referral || (data.message && data.message.referral)) {
                const ref = data.referral || data.message.referral;
                fuente = (ref.source_url && ref.source_url.includes('instagram')) ? 'instagram' : 'facebook';
            }

            const alerta = calcularAlertaQuincena();
            const tipoAlerta = (data.Dia_Cita && String(data.Dia_Cita).trim() !== '') ? 'SEGUIMIENTO_MEDICO' : 'VENTA';

            const upsertData = {
                phone_number: phoneStr,
                Nombre: data.Nombre,
                Ciudad: data.Ciudad,
                Motivo_Consulta: data.Motivo_Consulta,
                Temperatura: data.Temperatura,
                Resumen: data.Resumen,
                Dia_Cita: data.Dia_Cita,
                Hora_Cita: data.Hora_Cita,
                Ultima_Interaccion: new Date().toISOString(),
                Fuente: fuente,
                Fecha_Seguimiento: alerta.toISOString().split('T')[0],
                Tipo_Alerta: tipoAlerta,
                Estado_Alerta: 'PENDIENTE'
            };

            Object.keys(upsertData).forEach(key => {
                if (upsertData[key] === undefined || upsertData[key] === null || upsertData[key] === '') {
                    delete upsertData[key];
                }
            });

            if (upsertData.Dia_Cita && upsertData.Hora_Cita) {
                const existingByPhone = Array.from(leadsCacheMap.values()).find(l => l.phone_number === phoneStr);
                const conflict = await checkAppointmentConflict({
                    id: existingByPhone ? existingByPhone.id : null,
                    Dia_Cita: upsertData.Dia_Cita,
                    Hora_Cita: upsertData.Hora_Cita,
                    Temperatura: upsertData.Temperatura,
                    Estado_Alerta: upsertData.Estado_Alerta
                });
                if (conflict) {
                    return res.status(409).json({ success: false, conflict: true, conflictType: conflict.conflictType, error: conflict.message });
                }
            }

            if (IS_MOCK_MODE) {
                const existing = Array.from(leadsCacheMap.values()).find(l => l.phone_number === phoneStr);
                const row = {
                    ...(existing || { id: `mock-${crypto.randomUUID()}`, created_at: new Date().toISOString() }),
                    ...upsertData
                };
                applyLeadChangeToCache(row, 'UPDATE');
            } else {
                const { data: upsertedRows, error } = await supabase
                    .from('leads')
                    .upsert(upsertData, { onConflict: 'phone_number' })
                    .select(LEAD_SELECT_COLUMNS);
                if (error) throw error;
                if (upsertedRows && upsertedRows[0]) applyLeadChangeToCache(upsertedRows[0], 'UPDATE');
            }

            debouncedBroadcast();
            console.log(`[Webhook] Procesado paciente: ${phoneStr}`);
        } else if (Array.isArray(data) && !IS_MOCK_MODE) {
            for (const row of data) {
                if (row && row.Telefono) {
                    const phoneStr = String(row.Telefono).replace(/[^0-9]/g, '');
                    const { data: upRows } = await supabase.from('leads').upsert({
                        phone_number: phoneStr,
                        Nombre: row.Nombre,
                        Ciudad: row.Ciudad,
                        Motivo_Consulta: row.Motivo_Consulta,
                        Temperatura: row.Temperatura,
                        Resumen: row.Resumen,
                        Dia_Cita: row.Dia_Cita,
                        Hora_Cita: row.Hora_Cita
                    }, { onConflict: 'phone_number' }).select(LEAD_SELECT_COLUMNS);
                    if (upRows && upRows[0]) applyLeadChangeToCache(upRows[0], 'UPDATE');
                }
            }
            debouncedBroadcast();
        }

        res.status(200).json({ success: true });
    } catch (error) {
        console.error('Error procesando webhook:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Endpoint para guardar cambios desde el Dashboard
app.post('/api/update', async (req, res) => {
    try {
        const updatedRow = { ...(req.body || {}) };
        if (!updatedRow.id) return res.status(400).json({ error: 'Falta ID' });

        const forceOverlap = updatedRow.force_overlap === true || req.query.force === '1';
        delete updatedRow.force_overlap;
        delete updatedRow.Telefono;

        if (!forceOverlap && updatedRow.Dia_Cita && updatedRow.Hora_Cita) {
            const conflict = await checkAppointmentConflict(updatedRow);
            if (conflict) {
                return res.status(409).json({
                    success: false,
                    conflict: true,
                    conflictType: conflict.conflictType,
                    error: conflict.message
                });
            }
        }

        if (!IS_MOCK_MODE) {
            const { error } = await supabase.from('leads').update(updatedRow).eq('id', updatedRow.id);
            if (error) throw error;
        }

        applyLeadChangeToCache(updatedRow, 'UPDATE');
        debouncedBroadcast();
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Endpoint para Acciones Masivas
app.post('/api/bulk-action', async (req, res) => {
    try {
        const { ids, action } = req.body || {};
        if (!ids || !Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'Faltan IDs' });

        let updatePayload = {};
        let isDelete = false;

        switch (action) {
            case 'asignar_bot':
                updatePayload = { Estado_Alerta: 'PROGRAMADA_BOT' };
                break;
            case 'marcar_perdido':
                updatePayload = { Temperatura: 'FRIO' };
                break;
            case 'descartar_alerta':
                updatePayload = { Estado_Alerta: 'DESCARTADA' };
                break;
            case 'eliminar':
                isDelete = true;
                break;
            default:
                return res.status(400).json({ error: 'Acción inválida' });
        }

        if (isDelete) {
            if (!IS_MOCK_MODE) {
                const { error } = await supabase.from('leads').update({ Temperatura: 'eliminado', Estado_Alerta: 'ELIMINADO' }).in('id', ids);
                if (error) throw error;
            }
            for (const id of ids) applyLeadChangeToCache({ id }, 'DELETE');
        } else {
            if (!IS_MOCK_MODE) {
                const { error } = await supabase.from('leads').update(updatePayload).in('id', ids);
                if (error) throw error;
            }
            for (const id of ids) applyLeadChangeToCache({ id, ...updatePayload }, 'UPDATE');
        }

        debouncedBroadcast();
        res.status(200).json({ success: true });
    } catch (error) {
        console.error('Error bulk action:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Endpoint para agregar paciente manualmente
app.post('/api/add', async (req, res) => {
    try {
        const newRow = { ...(req.body || {}) };
        const forceOverlap = newRow.force_overlap === true || req.query.force === '1';
        delete newRow.force_overlap;

        if (newRow.Telefono) {
            let num = String(newRow.Telefono).replace(/[^0-9]/g, '');
            if (num.startsWith('0') && num.length === 11) num = '58' + num.substring(1);
            if (num.startsWith('580') && num.length === 13) num = '58' + num.substring(3);
            newRow.phone_number = num;
        } else {
            return res.status(400).json({ error: 'Teléfono es requerido' });
        }
        delete newRow.id;
        delete newRow.Telefono;

        if (!forceOverlap && newRow.Dia_Cita && newRow.Hora_Cita) {
            const conflict = await checkAppointmentConflict(newRow);
            if (conflict) {
                return res.status(409).json({
                    success: false,
                    conflict: true,
                    conflictType: conflict.conflictType,
                    error: conflict.message
                });
            }
        }

        const hoy = new Date();
        const quincena = calcularAlertaQuincena(hoy);
        newRow.Fecha_Seguimiento = quincena.toISOString().split('T')[0];
        newRow.Estado_Alerta = 'PENDIENTE';
        if (!newRow.Fuente) newRow.Fuente = 'organico';
        newRow.Ultima_Interaccion = hoy.toISOString();

        if (IS_MOCK_MODE) {
            if (Array.from(leadsCacheMap.values()).some(l => l.phone_number === newRow.phone_number)) {
                throw new Error('El paciente ya existe (este número de teléfono ya está registrado).');
            }
            const created = {
                id: `mock-${crypto.randomUUID()}`,
                created_at: hoy.toISOString(),
                ...newRow
            };
            applyLeadChangeToCache(created, 'INSERT');
        } else {
            const { data: insertedRows, error } = await supabase.from('leads').insert(newRow).select(LEAD_SELECT_COLUMNS);
            if (error) {
                if (error.code === '23505') {
                    throw new Error('El paciente ya existe (este número de teléfono ya está registrado).');
                }
                throw error;
            }
            if (insertedRows && insertedRows[0]) applyLeadChangeToCache(insertedRows[0], 'INSERT');
        }

        debouncedBroadcast();
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Endpoint para eliminar paciente (Soft Delete)
app.post('/api/delete', async (req, res) => {
    try {
        const { id } = req.body || {};
        if (!id) return res.status(400).json({ error: 'Falta ID' });

        if (!IS_MOCK_MODE) {
            const { error } = await supabase.from('leads').update({ Temperatura: 'eliminado', Estado_Alerta: 'ELIMINADO' }).eq('id', id);
            if (error) throw error;
        }

        applyLeadChangeToCache({ id }, 'DELETE');
        debouncedBroadcast();
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ==========================================
// ENDPOINTS PARA AGENDA_BLOQUEOS
// ==========================================
app.get('/api/bloqueos', async (req, res) => {
    try {
        if (!supabase && !IS_MOCK_MODE) return res.json([]);
        const force = req.query.force === '1' || req.query.force === 'true';
        const data = await fetchAllBloqueos(force);
        res.json(data || []);
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/bloqueos', async (req, res) => {
    try {
        const { tipo, fecha, hora, motivo } = req.body || {};
        if (!tipo || !fecha) {
            return res.status(400).json({ success: false, error: 'Faltan datos obligatorios (tipo, fecha)' });
        }

        const newBlock = {
            tipo,
            fecha,
            hora: hora || (tipo === 'dia' ? 'TODO EL DIA' : (tipo === 'semana' ? 'TODA LA SEMANA' : '')),
            motivo: motivo || 'Agenda Bloqueada'
        };

        let createdItem;
        if (IS_MOCK_MODE) {
            createdItem = { id: `mock-blk-${crypto.randomUUID()}`, created_at: new Date().toISOString(), ...newBlock };
        } else {
            const { data, error } = await supabase
                .from('agenda_bloqueos')
                .insert([newBlock])
                .select();
            if (error) throw error;
            createdItem = data && data.length > 0 ? data[0] : newBlock;
        }

        if (bloqueosCacheLoaded && createdItem && !bloqueosCache.some(b => String(b.id) === String(createdItem.id))) {
            bloqueosCache = [createdItem, ...bloqueosCache];
        }
        io.emit('bloqueo_creado', createdItem);
        res.json({ success: true, data: createdItem });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.delete('/api/bloqueos/:id', async (req, res) => {
    try {
        const { id } = req.params;
        if (!id) return res.status(400).json({ success: false, error: 'Falta ID de bloqueo' });

        if (!IS_MOCK_MODE) {
            const { error } = await supabase
                .from('agenda_bloqueos')
                .delete()
                .eq('id', id);
            if (error) throw error;
        }

        if (bloqueosCacheLoaded) {
            bloqueosCache = bloqueosCache.filter(b => String(b.id) !== String(id));
        }
        io.emit('bloqueo_eliminado', id);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ==========================================
// AUTENTICACIÓN ESTRICTA EN SOCKET.IO (io.use)
// ==========================================
io.use(async (socket, next) => {
    const authToken =
        socket.handshake.auth?.token ||
        extractBearerToken(socket.handshake.headers?.authorization) ||
        socket.handshake.query?.token ||
        '';

    const check = await verifyUserToken(authToken);
    if (!check.ok) {
        logSecurityEvent('SOCKET_UNAUTHORIZED', {
            ip: getClientIp(socket.handshake),
            status: check.status,
            email: check.unauthorizedEmail || undefined
        });
        return next(new Error(check.error || 'Unauthorized'));
    }

    socket.user = check.user;
    return next();
});

io.on('connection', async (socket) => {
    console.log(`[Socket] Cliente autenticado conectado: ${socket.id} (${socket.user?.email || 'user'})`);

    try {
        if (supabase || IS_MOCK_MODE) {
            const data = await fetchAllActiveLeads();
            if (data) socket.emit('actualizacion_completa', data);

            const bData = await fetchAllBloqueos();
            if (bData) socket.emit('bloqueos_actualizados', bData);
        }
    } catch (e) {
        console.error('[Socket] Error cargando datos iniciales:', e.message || e);
    }

    socket.on('disconnect', () => {
        console.log(`[Socket] Cliente desconectado: ${socket.id}`);
    });
});

// Escuchar cambios en tiempo real desde Supabase -> actualiza SOLO la fila modificada en RAM
if (supabase && !IS_MOCK_MODE) {
    supabase
        .channel('schema-db-changes')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'leads' }, (payload) => {
            if (!leadsCacheLoaded) return;
            const ev = (payload.eventType || '').toUpperCase();
            if (ev === 'DELETE') {
                if (payload.old && payload.old.id) applyLeadChangeToCache(payload.old, 'DELETE');
            } else if (payload.new && payload.new.id) {
                applyLeadChangeToCache(payload.new, ev || 'UPDATE');
            }
            debouncedBroadcast();
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'agenda_bloqueos' }, (payload) => {
            if (!bloqueosCacheLoaded) return;
            const ev = (payload.eventType || '').toUpperCase();
            if (ev === 'DELETE' && payload.old && payload.old.id !== undefined) {
                bloqueosCache = bloqueosCache.filter(b => String(b.id) !== String(payload.old.id));
            } else if (ev === 'INSERT' && payload.new) {
                if (!bloqueosCache.some(b => String(b.id) === String(payload.new.id))) {
                    bloqueosCache = [payload.new, ...bloqueosCache];
                }
            } else if (ev === 'UPDATE' && payload.new) {
                bloqueosCache = bloqueosCache.map(b => String(b.id) === String(payload.new.id) ? payload.new : b);
            }
            if (io.engine.clientsCount > 0) {
                io.emit('bloqueos_actualizados', bloqueosCache);
            }
        })
        .subscribe();
}

server.listen(PORT, '0.0.0.0', () => {
    console.log(`=== Servidor Dashboard V2 Blindado Activo ===`);
    console.log(`Puerto: ${PORT} (0.0.0.0) | Modo Prueba (MOCK_MODE): ${IS_MOCK_MODE ? 'SÍ (Sin pacientes reales)' : 'NO (Producción)'}`);
    console.log(`Directorio estático: ${PUBLIC_DIR}`);
    if (!IS_MOCK_MODE && !supabaseUrl) console.log('⚠️ ADVERTENCIA: No se han configurado credenciales de Supabase en .env');
    if (!process.env.WEBHOOK_SECRET) console.log('🔒 INFO: WEBHOOK_SECRET no definido -> /webhook/n8n rechazará peticiones externas (fail-closed).');
});
