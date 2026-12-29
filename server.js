const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

require('dotenv').config();

// Initialize Supabase Client (Service Role for server-side privileged access)
const SUPABASE_URL = 'https://nqtqboeddlopocqnsblz.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'sb_publishable_NK9Yw0mUpVTo5btwnp8d7A_2ZI4efVV';
const supabaseClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

// Admin password comes only from the environment (.env locally, Environment tab on Render).
// If it is missing, admin login is disabled.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
if (!ADMIN_PASSWORD) {
    console.warn('ADMIN_PASSWORD is not set. Admin login is disabled.');
}

// Key that signs admin sessions. Without ADMIN_SESSION_SECRET, sessions end when the server restarts.
const SESSION_KEY = crypto
    .createHmac('sha256', process.env.ADMIN_SESSION_SECRET || crypto.randomBytes(32))
    .update(ADMIN_PASSWORD)
    .digest();
const SESSION_HOURS = 12;


const app = express();
app.set('trust proxy', 1); // Render runs the app behind a proxy
const PORT = process.env.PORT || 3000;

// Allow requests from the main Godaddy domain, Render URL itself, and localhost for dev
const allowedOrigins = [
    'http://localhost:3000',
    'http://localhost:5500', 
    'http://127.0.0.1:5500',
    'https://drinterface.in',
    'https://www.drinterface.in'
];

app.use(cors({
    origin: '*', // Relaxed for development stability
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept']
}));
app.use(express.json());

// Load valid users from firebase-config.js (Mock approach for local validation if needed)

const storage = multer.memoryStorage();
const upload = multer({
    storage: storage,
    limits: { fileSize: 25 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) return cb(null, true);
        const err = new Error('Only image files can be uploaded.');
        err.status = 400;
        cb(err);
    }
});

// Public forms: accept only text, within a sensible length
const isText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;
const clip = (value, max, fallback) => (typeof value === 'string' && value ? value.slice(0, max) : fallback);
const escapeHtml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Move logger to TOP
app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    next();
});



// ──────────────────────────────────────────────────────────────────
// API: Admin Login (Secure)
// ──────────────────────────────────────────────────────────────────
const sign = (value) => crypto.createHmac('sha256', SESSION_KEY).update(value).digest('hex');

function safeEqual(a, b) {
    const hash = (v) => crypto.createHash('sha256').update(String(v)).digest();
    return crypto.timingSafeEqual(hash(a), hash(b));
}

function createToken() {
    const expires = String(Date.now() + SESSION_HOURS * 60 * 60 * 1000);
    return `${expires}.${sign(expires)}`;
}

function isValidToken(token) {
    const [expires, signature] = String(token || '').split('.');
    if (!expires || !signature) return false;
    return safeEqual(signature, sign(expires)) && Number(expires) > Date.now();
}

// Every /api route needs an admin session unless it is listed here.
const PUBLIC_ROUTES = new Set([
    'POST /api/admin/login',
    'GET /api/projects',
    'GET /api/version',
    'GET /api/site-feedback',
    'POST /api/submit-review',
    'POST /api/submit-user-reply',
    'POST /api/submit-feedback',
    'POST /api/track-visitor'
]);

app.use('/api', (req, res, next) => {
    const route = `${req.method} ${req.baseUrl}${req.path}`;
    if (PUBLIC_ROUTES.has(route) || route.startsWith('GET /api/approved-reviews/')) return next();

    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (isValidToken(token)) return next();
    res.status(401).json({ error: 'Admin login required' });
});

// Slow down password guessing: 10 wrong attempts per IP every 15 minutes
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 10;
const loginFailures = new Map();

app.post('/api/admin/login', (req, res) => {
    if (!ADMIN_PASSWORD) {
        return res.status(503).json({ success: false, error: 'ADMIN_PASSWORD is not set on the server.' });
    }

    const now = Date.now();
    for (const [ip, entry] of loginFailures) {
        if (entry.resetAt <= now) loginFailures.delete(ip);
    }
    const entry = loginFailures.get(req.ip) || { count: 0, resetAt: now + LOGIN_WINDOW_MS };
    if (entry.count >= MAX_LOGIN_FAILURES) {
        return res.status(429).json({ success: false, error: 'Too many attempts. Try again in 15 minutes.' });
    }

    const { password } = req.body || {};
    if (typeof password === 'string' && safeEqual(password, ADMIN_PASSWORD)) {
        loginFailures.delete(req.ip);
        return res.json({ success: true, token: createToken() });
    }

    entry.count++;
    loginFailures.set(req.ip, entry);
    res.status(401).json({ success: false, error: 'Incorrect password' });
});


// ──────────────────────────────────────────────────────────────────
// API: Upload Image to Supabase Storage
// ──────────────────────────────────────────────────────────────────
app.post('/api/upload', upload.single('image'), async (req, res) => {
    console.log(`[DEBUG /api/upload] Route hit! File present: ${!!req.file}`);
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No image file provided' });
        }

        const fileExt = req.file.originalname.split('.').pop();
        const fileName = `${Date.now()}_${Math.random().toString(36).substring(7)}.${fileExt}`;

        const { data, error } = await supabaseClient
            .storage
            .from('project-images') // User's known bucket name
            .upload(fileName, req.file.buffer, {
                contentType: req.file.mimetype,
                upsert: false
            });

        if (error) throw error;

        // Get public URL
        const { data: publicUrlData } = supabaseClient
            .storage
            .from('project-images')
            .getPublicUrl(fileName);

        res.json({ success: true, url: publicUrlData.publicUrl });
    } catch (e) {
        console.error('[POST /api/upload] Error:', e);
        res.status(500).json({ error: e.message });
    }
});

function getLocalProjectsFallback() {
    try {
        const gamesPath = path.join(__dirname, '../scripts/gamesData.js');
        if (fs.existsSync(gamesPath)) {
            const content = fs.readFileSync(gamesPath, 'utf8');
            const vm = require('vm');
            const data = vm.runInNewContext(content + '; gamesData;');
            if (Array.isArray(data)) {
                return data.map((g, idx) => {
                    const isUX = g.Type === 'ui-ux' || g.type === 'ui-ux';
                    const rawName = g.Name || g.name || 'Untitled';
                    const cleanName = rawName.replace(' - Apps on Google Play', '').replace(' – Apps on Google Play', '').replace('OE', '').trim();
                    const id = g.id || (isUX ? `local_ux_${idx}` : ('cp_' + cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_')));
                    const companyName = g.Company || g.company || g.company_name || (Array.isArray(g.Owners) ? g.Owners[0] : (g.Owners || (Array.isArray(g.owners) ? g.owners[0] : (g.owners || (isUX ? 'Darshan Ranpariya' : 'OEngines Games')))));
                    return {
                        id,
                        name: cleanName,
                        type: isUX ? 'ui-ux' : 'company',
                        company: companyName,
                        company_name: companyName,
                        owners: [companyName],
                        image: g.Image || g.image || '',
                        url: g.Url || g.url || '',
                        tags: g.Tags || g.tags || (isUX ? ['Web Design'] : ['Company Game']),
                        tools: g.Tools || g.tools || [],
                        assets: g.assets || { presentationImages: g.FullImage ? [g.FullImage] : [] }
                    };
                });
            }
        }
    } catch (err) {
        console.error('Error reading local fallback in server:', err);
    }
    return [];
}

// ──────────────────────────────────────────────────────────────────
// API: CMS Get All Projects 
// ──────────────────────────────────────────────────────────────────
app.get('/api/projects', async (req, res) => {
    try {
        const { data, error } = await supabaseClient
            .from('projects')
            .select('*')
            .order('created_at', { ascending: false });
        
        if (error) throw error;
        res.json(data || []);
    } catch (e) {
        console.warn('Supabase offline/error in /api/projects. Serving local fallback:', e.message);
        const fallback = getLocalProjectsFallback();
        res.json(fallback);
    }
});

app.get('/api/version', (req, res) => {
    res.json({ version: '2.0.1', status: 'Healthy', timestamp: new Date().toISOString() });
});

// ──────────────────────────────────────────────────────────────────
// API: Create/Update Project
// ──────────────────────────────────────────────────────────────────
app.post('/api/project', async (req, res) => {
    try {
        const projectData = { ...req.body };
        if (!projectData || !projectData.id) {
            return res.status(400).json({ error: 'Missing project data or ID' });
        }

        // Sanitize: Supabase 'projects' table stores company in 'owners'
        if (projectData.company || projectData.company_name) {
            const companyName = projectData.company || projectData.company_name;
            if (!projectData.owners || projectData.owners.length === 0) {
                projectData.owners = [companyName];
            }
            if (!projectData.assets) projectData.assets = {};
            projectData.assets.company = companyName;
            delete projectData.company;
            delete projectData.company_name;
        }

        const { data, error } = await supabaseClient
            .from('projects')
            .upsert(projectData)
            .select();

        if (error) throw error;
        res.json({ success: true, project: data[0] });
    } catch (e) {
        console.error('[POST /api/project] Error:', e);
        res.status(500).json({ error: e.message });
    }
});

// ──────────────────────────────────────────────────────────────────
// API: CMS Delete Project
// ──────────────────────────────────────────────────────────────────
app.delete('/api/project/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { error } = await supabaseClient
            .from('projects')
            .delete()
            .eq('id', id);

        if (error) throw error;
        res.json({ success: true, message: 'Project deleted' });
    } catch (e) {
        console.error('[DELETE /api/project] Error:', e);
        res.status(500).json({ error: e.message });
    }
});






// ──────────────────────────────────────────────────────────────────
// API: Public Review Submission (bypasses RLS via service key)
// ──────────────────────────────────────────────────────────────────
app.post('/api/submit-review', async (req, res) => {
    try {
        const { project_id, name, rating, comment } = req.body;

        if (!project_id || !name || !rating || !comment) {
            return res.status(400).json({ error: 'Missing required fields: project_id, name, rating, comment' });
        }
        if (!isText(project_id, 200) || !isText(name, 100) || !isText(comment, 3000)) {
            return res.status(400).json({ error: 'Name can be up to 100 characters and comment up to 3000.' });
        }
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).json({ error: 'Rating must be a whole number between 1 and 5' });
        }

        const { error } = await supabaseClient
            .from('project_reviews')
            .insert({
                project_id,
                name,
                rating,
                comment,
                status: 'pending',
                thread: []
            });

        if (error) throw error;

        res.json({ success: true, message: 'Review submitted successfully and is pending approval.' });
    } catch (e) {
        console.error('[submit-review] Error:', e);
        res.status(500).json({ error: e.message });
    }
});

// ──────────────────────────────────────────────────────────────────
// API: Submit User Reply to existing review thread (Service Key)
// ──────────────────────────────────────────────────────────────────
app.post('/api/submit-user-reply', async (req, res) => {
    try {
        const { reviewId, text } = req.body;
        if (!reviewId || !text) {
            return res.status(400).json({ error: 'Missing reviewId or text' });
        }
        if (!isText(text, 2000)) {
            return res.status(400).json({ error: 'Reply can be up to 2000 characters.' });
        }

        // 1. Fetch current thread
        const { data: review, error: fetchErr } = await supabaseClient
            .from('project_reviews')
            .select('thread, status')
            .eq('id', reviewId)
            .single();

        if (fetchErr) throw fetchErr;
        if (review.status !== 'approved') {
            return res.status(400).json({ error: 'This review is not open for replies.' });
        }

        // 2. Append user reply (hidden from the site until the admin approves it)
        const updatedThread = [...(review.thread || []), {
            id: crypto.randomUUID(),
            role: 'user',
            status: 'pending',
            text: text,
            timestamp: new Date().toISOString()
        }];

        // 3. Update thread
        const { error: updateErr } = await supabaseClient
            .from('project_reviews')
            .update({ thread: updatedThread })
            .eq('id', reviewId);

        if (updateErr) throw updateErr;

        console.log(`--> [THREAD] User reply added to review ${reviewId}`);
        res.json({ success: true });
    } catch (e) {
        console.error('[submit-user-reply] Error:', e);
        res.status(500).json({ error: e.message });
    }
});

// ──────────────────────────────────────────────────────────────────
// API: Admin Reply to existing review thread (Service Key)
// ──────────────────────────────────────────────────────────────────
app.post('/api/admin-reply', async (req, res) => {
    try {
        const { id, text } = req.body;
        if (!id || !text) {
            return res.status(400).json({ error: 'Missing review id or text' });
        }

        // 1. Fetch current thread
        const { data: review, error: fetchErr } = await supabaseClient
            .from('project_reviews')
            .select('thread')
            .eq('id', id)
            .single();

        if (fetchErr) throw fetchErr;

        // 2. Append admin reply
        const updatedThread = [...(review.thread || []), {
            role: 'admin',
            text: text,
            timestamp: new Date().toISOString()
        }];

        // 3. Update thread
        const { error: updateErr } = await supabaseClient
            .from('project_reviews')
            .update({ thread: updatedThread })
            .eq('id', id);

        if (updateErr) throw updateErr;

        console.log(`--> [THREAD] Admin reply added to review ${id}`);
        res.json({ success: true });
    } catch (e) {
        console.error('[admin-reply] Error:', e);
        res.status(500).json({ error: e.message });
    }
});

// ──────────────────────────────────────────────────────────────────
// API: Public Fetch Approved Reviews (bypasses RLS via service key)
// ──────────────────────────────────────────────────────────────────
app.get('/api/approved-reviews/:project_id', async (req, res) => {
    const { project_id } = req.params;
    const { data, error } = await supabaseClient
        .from('project_reviews')
        .select('*')
        .eq('project_id', project_id)
        .eq('status', 'approved')
        .order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    // Replies waiting for approval stay private
    res.json(data.map(review => ({
        ...review,
        thread: (review.thread || []).filter(msg => msg.status !== 'pending')
    })));
});

// ──────────────────────────────────────────────────────────────────
// API: Reviews (Admin Proxy to bypass RLS)
// ──────────────────────────────────────────────────────────────────
app.get('/api/reviews', async (req, res) => {
    try {
        const { data, error } = await supabaseClient
            .from('project_reviews')
            .select('*')
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.json(data || []);
    } catch (e) {
        console.warn('Supabase offline in /api/reviews:', e.message);
        res.json([]);
    }
});

app.put('/api/reviews/:id', async (req, res) => {
    const { id } = req.params;
    const { status, thread } = req.body;
    
    let updateData = {};
    if (status) updateData.status = status;
    if (thread) updateData.thread = thread;

    const { error } = await supabaseClient
        .from('project_reviews')
        .update(updateData)
        .eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
});

// Approve or delete one reply. Replies saved before approval existed have no id,
// so they are found by their timestamp.
async function changeReply(req, res, change) {
    const { id, replyId } = req.params;
    const { data: review, error: fetchErr } = await supabaseClient
        .from('project_reviews')
        .select('thread')
        .eq('id', id)
        .single();
    if (fetchErr) return res.status(500).json({ error: fetchErr.message });

    const thread = review.thread || [];
    const index = thread.findIndex(msg => (msg.id || msg.timestamp) === replyId);
    if (index === -1) return res.status(404).json({ error: 'Reply not found' });
    change(thread, index);

    const { error } = await supabaseClient
        .from('project_reviews')
        .update({ thread })
        .eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
}

app.put('/api/reviews/:id/replies/:replyId/approve', (req, res) =>
    changeReply(req, res, (thread, i) => { thread[i].status = 'approved'; }));

app.delete('/api/reviews/:id/replies/:replyId', (req, res) =>
    changeReply(req, res, (thread, i) => { thread.splice(i, 1); }));

app.delete('/api/reviews/:id', async (req, res) => {
    const { id } = req.params;
    const { error } = await supabaseClient
        .from('project_reviews')
        .delete()
        .eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
});

// ──────────────────────────────────────────────────────────────────
// API: Access Requests (Admin Proxy to bypass RLS)
// ──────────────────────────────────────────────────────────────────
app.get('/api/access_requests', async (req, res) => {
    try {
        const { data, error } = await supabaseClient
            .from('access_requests')
            .select('*')
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.json(data || []);
    } catch (e) {
        console.warn('Supabase offline in /api/access_requests:', e.message);
        res.json([]);
    }
});

app.delete('/api/access_requests/:id', async (req, res) => {
    const { id } = req.params;
    const { error } = await supabaseClient
        .from('access_requests')
        .delete()
        .eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
});



// ──────────────────────────────────────────────────────────────────
// API: Site Feedback (Portfolio-wide Reviews)
// ──────────────────────────────────────────────────────────────────
app.post('/api/submit-feedback', async (req, res) => {
    try {
        const { name, role, rating, comment } = req.body;
        console.log(`--> [FEEDBACK] Received submission from: ${name}`);

        if (!name || !comment) {
            return res.status(400).json({ error: 'Name and comment are required.' });
        }
        if (!isText(name, 100) || !isText(comment, 3000) || (role && !isText(role, 100))) {
            return res.status(400).json({ error: 'Name and role can be up to 100 characters and message up to 3000.' });
        }
        if (rating && (!Number.isInteger(rating) || rating < 1 || rating > 5)) {
            return res.status(400).json({ error: 'Rating must be a whole number between 1 and 5.' });
        }
        
        const initials = name.trim().split(/\s+/).map(w => w[0]).join('').toUpperCase().slice(0, 2);
        
        const feedbackData = {
            name,
            role: role || 'Visitor',
            rating: rating || 5,
            comment,
            avatar_initials: initials,
            status: 'pending'
        };

        const { error } = await supabaseClient.from('site_feedback').insert(feedbackData);
        
        if (error) {
            console.error('--> [FEEDBACK] Supabase Error:', error);
            return res.status(500).json({ error: `Supabase Error: ${error.message} (Code: ${error.code})` });
        }

        res.json({ success: true, message: 'Thank you! Your feedback has been submitted and is awaiting approval.' });
    } catch (e) {
        console.error('--> [FEEDBACK] System Error:', e);
        res.status(500).json({ error: `Internal Server Error: ${e.message}` });
    }
});

app.get('/api/site-feedback', async (req, res) => {
    try {
        const { data, error } = await supabaseClient
            .from('site_feedback')
            .select('*')
            .eq('status', 'approved')
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.json(data || []);
    } catch (e) {
        console.warn('Supabase offline in /api/site-feedback:', e.message);
        res.json([]);
    }
});

app.get('/api/admin-feedback', async (req, res) => {
    try {
        const { data, error } = await supabaseClient
            .from('site_feedback')
            .select('*')
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.json(data || []);
    } catch (e) {
        console.warn('Supabase offline in /api/admin-feedback:', e.message);
        res.json([]);
    }
});

app.put('/api/feedback/:id', async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    const { error } = await supabaseClient.from('site_feedback').update({ status }).eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
});

app.delete('/api/feedback/:id', async (req, res) => {
    const { id } = req.params;
    const { error } = await supabaseClient.from('site_feedback').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
});

// Removed logger from here (moved to top)

// ──────────────────────────────────────────────────────────────────
// API: Visitor Tracking (Custom Analytics)
// ──────────────────────────────────────────────────────────────────
// Visitors are saved in the Supabase table site_visitors (see supabase_schema.sql).
// Until that table exists they go to visitors.json, which Render erases on every deploy.
const VISITORS_FILE = path.join(__dirname, 'visitors.json');
const MAX_VISITORS = 1000;

function readVisitorsFile() {
    try {
        return JSON.parse(fs.readFileSync(VISITORS_FILE, 'utf8'));
    } catch (e) {
        return []; // no file yet
    }
}

async function saveVisitor(visitor) {
    const { error } = await supabaseClient.from('site_visitors').insert(visitor);
    if (!error) return;
    console.warn('[visitors] Supabase save failed, using visitors.json:', error.message);
    const visitors = [visitor, ...readVisitorsFile()].slice(0, MAX_VISITORS);
    fs.writeFileSync(VISITORS_FILE, JSON.stringify(visitors, null, 2));
}

app.post('/api/track-visitor', async (req, res) => {
    try {
        const { page, referrer, screenWidth, name, location } = req.body;
        // Parse IP
        const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        const userAgent = req.headers['user-agent'] || 'Unknown';
        
        let isMobile = false;
        if (/Mobi|Android/i.test(userAgent) || screenWidth <= 768) {
            isMobile = true;
        }

        const visitor = {
            id: 'v_' + Date.now() + '_' + Math.random().toString(36).substring(2,7),
            name: clip(name, 100, 'Anonymous'),
            location: clip(location, 200, 'Unknown'),
            ip: ip,
            page: clip(page, 200, 'Unknown'),
            referrer: clip(referrer, 500, 'Direct'),
            device: isMobile ? 'Mobile' : 'Desktop',
            timestamp: new Date().toISOString()
        };

        await saveVisitor(visitor);

        // Optional Telegram Alert from Backend
        const botToken = process.env.TELEGRAM_BOT_TOKEN;
        const chatId = process.env.TELEGRAM_CHAT_ID;
        if (botToken && chatId) {
            const telegramMsg = `🔔 <b>New Visitor on Website!</b>\n\n` +
                `📍 <b>Location:</b> ${escapeHtml(visitor.location)}\n` +
                `📄 <b>Page:</b> ${escapeHtml(visitor.page)}\n` +
                `📱 <b>Device:</b> ${visitor.device}\n` +
                `🔗 <b>Referrer:</b> ${escapeHtml(visitor.referrer)}\n` +
                `🌐 <b>IP:</b> ${escapeHtml(visitor.ip)}\n` +
                `⏰ <b>Time:</b> ${new Date().toLocaleString()}`;

            fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: chatId, text: telegramMsg, parse_mode: 'HTML' })
            }).catch(err => console.error('Telegram notification error:', err.message));
        }

        res.json({ success: true });
    } catch (e) {
        console.error('--> [TRACK VISITOR] Error:', e);
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/visitors', async (req, res) => {
    const { data, error } = await supabaseClient
        .from('site_visitors')
        .select('*')
        .order('timestamp', { ascending: false })
        .limit(MAX_VISITORS);
    if (error) console.warn('[visitors] Supabase read failed:', error.message);

    const visitors = [...(data || []), ...readVisitorsFile()]
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
        .slice(0, MAX_VISITORS);
    res.json(visitors);
});

// Add global error handler to catch unseen upload/multer errors
app.use((err, req, res, next) => {
    console.error("--> [EXPRESS ERROR HANDLER] Caught error:", err);
    if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'Image is larger than 25 MB.' });
    }
    const status = err.status || 500;
    res.status(status).json({ error: status < 500 ? err.message : 'Internal Server Error' });
});

app.listen(PORT, async () => {
    console.log(`🚀 Admin API Server is running on port ${PORT}!`);
});
