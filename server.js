require('dotenv').config();

// CRITICAL: Polyfill WebSocket ANTES de importar Supabase
// Supabase Realtime requiere WebSocket nativo (Node 22+) o un polyfill global
const WebSocket = require('ws');
if (!globalThis.WebSocket) {
    globalThis.WebSocket = WebSocket;
}

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST", "OPTIONS"]
    }
});

app.use(cors());
app.use(express.json());
app.use(express.static('public')); // Sirve el dashboard.html y recursos

// Conexión a Supabase
const supabaseUrl = process.env.SUPABASE_URL || '';
const supabaseKey = process.env.SUPABASE_KEY || ''; // Debe ser la Service Role Key para el backend
const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false },
    realtime: {
        transport: WebSocket
    }
});

// ==========================================
// CACHE EN MEMORIA + PARCHES INCREMENTALES
// (Evita re-descargar toda la tabla leads en cada mensaje de WhatsApp -> ahorra ~99% de egress en Supabase)
// ==========================================
const LEAD_SELECT_COLUMNS = 'id,phone_number,status,created_at,updated_at,Ultima_Interaccion,Alerta_Quincena,Fuente,Conversacion_Abierta,Nombre,Ciudad,Motivo_Consulta,Temperatura,Resumen,Dia_Cita,Hora_Cita,Notas,Fecha_Seguimiento,Tipo_Alerta,Estado_Alerta,bot_is_typing,requiere_asistencia_humana,chat_history';

const leadsCacheMap = new Map();
let leadsCacheLoaded = false;
let leadsLoadPromise = null;
let lastLeadsErrorAt = 0;

let bloqueosCache = [];
let bloqueosCacheLoaded = false;
let bloqueosLoadPromise = null;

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

// Helper paginado para cargar TODOS los leads activos UNA sola vez en RAM (single-flight)
async function fetchAllActiveLeads(forceRefresh = false) {
    if (!supabaseUrl) return [];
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
    if (!supabaseUrl) return [];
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

// Helper para emitir a los clientes conectados DESDE RAM (0 consultas extra a Supabase)
function broadcastData() {
    if (!supabaseUrl || !leadsCacheLoaded) return;
    if (io.engine.clientsCount === 0) return;
    io.emit('actualizacion_completa', getSortedCachedLeads());
}

// Debounce para agrupar escrituras consecutivas de n8n en un solo emit por WebSocket
let _broadcastTimer = null;
function debouncedBroadcast() {
    if (io.engine.clientsCount === 0) return;
    if (_broadcastTimer) clearTimeout(_broadcastTimer);
    _broadcastTimer = setTimeout(() => {
        broadcastData();
    }, 1500);
}

// Helper para calcular fecha de seguimiento de quincena (días 15 y 30)
function calcularAlertaQuincena() {
    const ahora = new Date();
    const dia = ahora.getDate();
    let mes = ahora.getMonth();
    let anio = ahora.getFullYear();
    let fechaAlerta = new Date();

    if (dia < 15) {
        // Antes del 15 -> Alerta el 15
        fechaAlerta = new Date(anio, mes, 15, 9, 0, 0);
    } else if (dia >= 15 && dia < 30) {
        // Entre el 15 y el 29 -> Alerta el 30
        fechaAlerta = new Date(anio, mes, 30, 9, 0, 0);
    } else {
        // Día 30 o 31 -> Alerta el 15 del mes siguiente
        if (mes === 11) { mes = 0; anio++; } else { mes++; }
        fechaAlerta = new Date(anio, mes, 15, 9, 0, 0);
    }
    return fechaAlerta;
}

// Endpoint para que el Frontend obtenga las credenciales públicas de Supabase
app.get('/api/config', (req, res) => {
    res.json({
        SUPABASE_URL: process.env.SUPABASE_URL || '',
        SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY || ''
    });
});

// Ruta de prueba
app.get('/api/status', async (req, res) => {
    let dbStatus = 'disconnected';
    if (supabaseUrl) {
        const { error } = await supabase.from('bot_config').select('id').limit(1);
        dbStatus = error ? 'error' : 'connected';
    }
    res.json({ status: 'online', db: dbStatus, clients: io.engine.clientsCount });
});

// Endpoint para que n8n consulte si el bot debe responder o no
app.get('/api/bot-status', async (req, res) => {
    try {
        const phone = req.query.phone;
        
        // 1. Ver estado global del bot
        const { data: config } = await supabase.from('bot_config').select('is_active').eq('id', 1).single();
        let botActivo = config ? config.is_active : true; // Por defecto activo si no hay registro

        // 2. Si nos pasan el teléfono, verificar si esa conversación en específico está abierta por humano
        if (botActivo && phone) {
            // Normalizar telefono (n8n a veces manda @s.whatsapp.net o similar, extraemos solo números)
            const phoneStr = phone.replace(/[^0-9]/g, '');
            const { data: lead } = await supabase.from('leads').select('Conversacion_Abierta').ilike('phone_number', `%${phoneStr}%`).single();
            if (lead && lead.Conversacion_Abierta === true) {
                botActivo = false; // Pausar bot para este paciente
            }
        }

        res.json({ active: botActivo });
    } catch (error) {
        console.error("Error en bot-status:", error);
        res.json({ active: true }); // Failsafe
    }
});

// Endpoint para encender/apagar el bot global desde el Dashboard
app.post('/api/toggle-bot', async (req, res) => {
    try {
        const newState = req.body.active;
        await supabase.from('bot_config').upsert({ id: 1, is_active: newState });
        io.emit('bot_status_changed', newState);
        res.json({ success: true, active: newState });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Endpoint para que el Frontend obtenga el estado global del bot (legacy)
app.get('/api/bot-status-global', async (req, res) => {
    try {
        const { data: config } = await supabase.from('bot_config').select('is_active').eq('id', 1).single();
        res.json({ active: config ? config.is_active : true });
    } catch (error) {
        res.json({ active: true });
    }
});

// Endpoint para que el Frontend obtenga la configuracion completa del bot
app.get('/api/bot-config-global', async (req, res) => {
    try {
        const { data: config } = await supabase.from('bot_config').select('*').eq('id', 1).single();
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

// Endpoint para guardar configuracion general del bot (sabados, etc)
app.post('/api/bot-config', async (req, res) => {
    try {
        const { saturday_enabled, saturday_start, saturday_end, saturday_mode, saturday_specific_dates, saturday_consultation_type } = req.body;
        await supabase.from('bot_config').upsert({ 
            id: 1, 
            saturday_enabled: saturday_enabled,
            saturday_start: saturday_start,
            saturday_end: saturday_end,
            saturday_mode: saturday_mode,
            saturday_specific_dates: saturday_specific_dates,
            saturday_consultation_type: saturday_consultation_type
        });
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Endpoint para que el Frontend obtenga los datos (desde caché en RAM; ?force=1 refresca)
app.get('/api/data', async (req, res) => {
    try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const data = await fetchAllActiveLeads(force);
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// WEBHOOK para n8n
app.post('/webhook/n8n', async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        // Basic Security Check (Optional, configured via ENV)
        if (process.env.WEBHOOK_SECRET && authHeader !== `Bearer ${process.env.WEBHOOK_SECRET}`) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const data = req.body;
        
        // Si n8n envía un objeto individual (flujo normal según tu JSON actualizado)
        if (data.Telefono) {
            // Ignorar por completo si es un grupo de WhatsApp
            if (data.Telefono.includes('@g.us')) {
                return res.status(200).json({ message: 'Mensajes de grupos (@g.us) ignorados por el sistema' });
            }

            let phoneStr = data.Telefono.replace(/[^0-9]/g, '');
            if (!phoneStr) return res.status(400).json({ error: 'No phone' });
            if (phoneStr.startsWith('0') && phoneStr.length === 11) phoneStr = '58' + phoneStr.substring(1);
            if (phoneStr.startsWith('580') && phoneStr.length === 13) phoneStr = '58' + phoneStr.substring(3);

            // Detectar fuente: Usar lo que envíe n8n explícitamente en "Fuente".
            // Si n8n nos manda todo el payload de WhatsApp anidado, buscamos el referral.
            let fuente = 'organico';
            if (data.Fuente && !data.Fuente.includes('{{')) {
                fuente = data.Fuente.toLowerCase();
            } else if (data.referral || (data.message && data.message.referral)) {
                // Si encontramos la etiqueta de Ads (referral) de WhatsApp directamente
                const ref = data.referral || data.message.referral;
                if (ref.source_url && ref.source_url.includes('instagram')) {
                    fuente = 'instagram';
                } else {
                    fuente = 'facebook'; // por defecto si es ad pero no ig
                }
            }

            // Alerta Quincena
            const alerta = calcularAlertaQuincena();
            const tipoAlerta = (data.Dia_Cita && data.Dia_Cita.trim() !== '') ? 'SEGUIMIENTO_MEDICO' : 'VENTA';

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

            // Solo actualizar campos que tengan valor
            Object.keys(upsertData).forEach(key => {
                if (upsertData[key] === undefined || upsertData[key] === null || upsertData[key] === "") {
                    delete upsertData[key];
                }
            });

            // Upsert (Actualizar si existe por phone_number, insertar si no)
            const { data: upsertedRows, error } = await supabase
                .from('leads')
                .upsert(upsertData, { onConflict: 'phone_number' })
                .select(LEAD_SELECT_COLUMNS);
            
            if (error) throw error;
            if (upsertedRows && upsertedRows[0]) applyLeadChangeToCache(upsertedRows[0], 'UPDATE');

            debouncedBroadcast();
            console.log(`[Webhook] Procesado paciente: ${phoneStr}`);
        } else if (Array.isArray(data)) {
            // Legacy/Masivo (por si mandas el array de google sheets)
            for (const row of data) {
                if (row.Telefono) {
                    const phoneStr = row.Telefono.replace(/[^0-9]/g, '');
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
        const updatedRow = req.body;
        if (!updatedRow || !updatedRow.id) return res.status(400).json({ error: "Falta ID" });
        
        // Evitar error de columna inexistente
        delete updatedRow.Telefono;
        
        const { error } = await supabase.from('leads').update(updatedRow).eq('id', updatedRow.id);
        if (error) throw error;
        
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
        const { ids, action } = req.body;
        if (!ids || !Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: "Faltan IDs" });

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
                return res.status(400).json({ error: "Acción inválida" });
        }

        if (isDelete) {
            const { error } = await supabase.from('leads').update({ Temperatura: 'eliminado', Estado_Alerta: 'ELIMINADO' }).in('id', ids);
            if (error) throw error;
            for (const id of ids) applyLeadChangeToCache({ id }, 'DELETE');
        } else {
            const { error } = await supabase.from('leads').update(updatePayload).in('id', ids);
            if (error) throw error;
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
        const newRow = req.body;
        if (newRow.Telefono) {
            let num = newRow.Telefono.replace(/[^0-9]/g, '');
            if (num.startsWith('0') && num.length === 11) num = '58' + num.substring(1);
            if (num.startsWith('580') && num.length === 13) num = '58' + num.substring(3);
            newRow.phone_number = num;
        } else {
            return res.status(400).json({ error: "Teléfono es requerido" });
        }
        delete newRow.id; // Supabase autogenera el uuid
        delete newRow.Telefono; // EVITAR ERROR DE COLUMNA
        
        // Calcular campos de alerta
        const hoy = new Date();
        const quincena = calcularAlertaQuincena(hoy);
        newRow.Fecha_Seguimiento = quincena.toISOString().split('T')[0];
        newRow.Estado_Alerta = 'PENDIENTE';
        if (!newRow.Fuente) newRow.Fuente = 'organico';
        newRow.Ultima_Interaccion = hoy.toISOString();
        
        const { data: insertedRows, error } = await supabase.from('leads').insert(newRow).select(LEAD_SELECT_COLUMNS);
        if (error) {
            if (error.code === '23505') {
                throw new Error("El paciente ya existe (este número de teléfono ya está registrado).");
            }
            throw error;
        }
        if (insertedRows && insertedRows[0]) applyLeadChangeToCache(insertedRows[0], 'INSERT');
        
        debouncedBroadcast();
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Endpoint para eliminar paciente (Soft Delete)
app.post('/api/delete', async (req, res) => {
    try {
        const { id } = req.body;
        if (!id) return res.status(400).json({ error: "Falta ID" });
        
        // Soft delete: Cambiamos Temperatura a 'eliminado' en vez de borrar de Supabase
        const { error } = await supabase.from('leads').update({ Temperatura: 'eliminado', Estado_Alerta: 'ELIMINADO' }).eq('id', id);
        if (error) throw error;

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

// Obtener todos los bloqueos (desde caché en RAM)
app.get('/api/bloqueos', async (req, res) => {
    try {
        if (!supabaseUrl) return res.json([]);
        const force = req.query.force === '1' || req.query.force === 'true';
        const data = await fetchAllBloqueos(force);
        res.json(data || []);
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Crear nuevo bloqueo
app.post('/api/bloqueos', async (req, res) => {
    try {
        const { tipo, fecha, hora, motivo } = req.body;
        if (!tipo || !fecha) {
            return res.status(400).json({ success: false, error: "Faltan datos obligatorios (tipo, fecha)" });
        }

        const newBlock = {
            tipo,
            fecha,
            hora: hora || (tipo === 'dia' ? 'TODO EL DIA' : (tipo === 'semana' ? 'TODA LA SEMANA' : '')),
            motivo: motivo || 'Agenda Bloqueada'
        };

        const { data, error } = await supabase
            .from('agenda_bloqueos')
            .insert([newBlock])
            .select();
        
        if (error) throw error;

        const createdItem = data && data.length > 0 ? data[0] : newBlock;
        if (bloqueosCacheLoaded && createdItem && !bloqueosCache.some(b => String(b.id) === String(createdItem.id))) {
            bloqueosCache = [createdItem, ...bloqueosCache];
        }
        io.emit('bloqueo_creado', createdItem);
        res.json({ success: true, data: createdItem });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Eliminar bloqueo por ID
app.delete('/api/bloqueos/:id', async (req, res) => {
    try {
        const { id } = req.params;
        if (!id) return res.status(400).json({ success: false, error: "Falta ID de bloqueo" });

        const { error } = await supabase
            .from('agenda_bloqueos')
            .delete()
            .eq('id', id);

        if (error) throw error;

        if (bloqueosCacheLoaded) {
            bloqueosCache = bloqueosCache.filter(b => String(b.id) !== String(id));
        }
        io.emit('bloqueo_eliminado', id);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Configuración de WebSockets (sirve caché en RAM -> 0 egress extra al recargar)
io.on('connection', async (socket) => {
    console.log(`[Socket] Nuevo cliente conectado: ${socket.id}`);
    
    // Enviar datos actuales al conectar (desde RAM; solo consulta Supabase la primera vez)
    try {
        if (supabaseUrl) {
            const data = await fetchAllActiveLeads();
            if (data) socket.emit('actualizacion_completa', data);

            const bData = await fetchAllBloqueos();
            if (bData) socket.emit('bloqueos_actualizados', bData);
        }
    } catch(e) {
        console.error('[Socket] Error cargando datos iniciales:', e.message || e);
    }

    socket.on('disconnect', () => {
        console.log(`[Socket] Cliente desconectado: ${socket.id}`);
    });
});

// Escuchar cambios en tiempo real desde Supabase -> actualiza SOLO la fila modificada en RAM (0 full-table scans!)
if (supabaseUrl) {
    supabase
      .channel('schema-db-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'leads' }, (payload) => {
          if (!leadsCacheLoaded) return; // Nadie ha abierto el dashboard todavía -> 0 trabajo y 0 egress
          const ev = (payload.eventType || '').toUpperCase();
          if (ev === 'DELETE') {
              if (payload.old && payload.old.id) applyLeadChangeToCache(payload.old, 'DELETE');
          } else if (payload.new && payload.new.id) {
              applyLeadChangeToCache(payload.new, ev || 'UPDATE');
          }
          debouncedBroadcast(); // Solo emite por WebSocket si hay clientes conectados (desde RAM)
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

// Arrancar el servidor
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
    console.log(`=== Servidor Dashboard V2 Activo ===`);
    console.log(`Puerto: ${PORT} (0.0.0.0)`);
    if (!supabaseUrl) console.log("⚠️ ADVERTENCIA: No se han configurado credenciales de Supabase en .env");
});
