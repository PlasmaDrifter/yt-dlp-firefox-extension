const express = require('express');
const bodyParser = require('body-parser');
const rateLimit = require('express-rate-limit');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = express();
const HOST = '127.0.0.1';
const PORT = Number(process.env.YTDLP_BRIDGE_PORT) || 16800;
const BRIDGE_VERSION = '1.1.1';
const FINISHED_RETENTION_MS = 3600 * 1000;

const MODE_FLAGS = {
    default: [],
    audio: ['-x'],
    single: ['--no-playlist'],
    playlist: ['--yes-playlist'],
};

// User-supplied extra yt-dlp arguments are matched against this allowlist
// (kept in sync with EXTRA_ARG_OPTIONS in server.py). Any extension or local
// process can reach the bridge, so options that run commands or write to
// arbitrary paths (--exec, -o, --paths, --config-locations, --downloader, ...)
// are deliberately absent. null = flag without a value; otherwise a regex the
// single value must fully match.
const ANY_VALUE_RE = /^[^\x00-\x1f\x7f-][^\x00-\x1f\x7f]{0,255}$/;
const MEDIA_FORMAT_RE = /^[A-Za-z0-9][A-Za-z0-9>/_-]{0,63}$/;
const SPONSORBLOCK_RE = /^[a-z_,-]{1,128}$/;
const RATE_RE = /^\d{1,9}(?:\.\d{1,3})?[KMGkmg]?$/;
const FRAGMENTS_RE = /^\d{1,2}$/;
const RETRIES_RE = /^(?:\d{1,4}|infinite)$/;
const EXTRA_ARG_OPTIONS = new Map([
    ['--cookies-from-browser',
        /^(?:brave|chrome|chromium|edge|firefox|opera|safari|vivaldi|whale)(?:\+[A-Za-z0-9_]{1,32})?(?::[^\x00-\x1f\x7f]{0,200})?$/i],
    ['-f', ANY_VALUE_RE],
    ['--format', ANY_VALUE_RE],
    ['-S', ANY_VALUE_RE],
    ['--format-sort', ANY_VALUE_RE],
    ['--merge-output-format', MEDIA_FORMAT_RE],
    ['--remux-video', MEDIA_FORMAT_RE],
    ['--recode-video', MEDIA_FORMAT_RE],
    ['--prefer-free-formats', null],
    ['--audio-format', MEDIA_FORMAT_RE],
    ['--audio-quality', /^(?:\d{1,2}|\d{1,4}[Kk])$/],
    ['-k', null],
    ['--keep-video', null],
    ['--write-subs', null],
    ['--write-auto-subs', null],
    ['--sub-langs', /^[A-Za-z0-9_,.*+?^$|()-]{1,128}$/],
    ['--sub-format', /^[A-Za-z0-9/]{1,64}$/],
    ['--embed-subs', null],
    ['--embed-thumbnail', null],
    ['--embed-metadata', null],
    ['--embed-chapters', null],
    ['--sponsorblock-remove', SPONSORBLOCK_RE],
    ['--sponsorblock-mark', SPONSORBLOCK_RE],
    ['-r', RATE_RE],
    ['--limit-rate', RATE_RE],
    ['-N', FRAGMENTS_RE],
    ['--concurrent-fragments', FRAGMENTS_RE],
    ['-R', RETRIES_RE],
    ['--retries', RETRIES_RE],
    ['--live-from-start', null],
    ['--no-mtime', null],
    ['--restrict-filenames', null],
]);
const MAX_EXTRA_ARGS = 40;

function validateExtraArgs(raw) {
    if (raw === undefined || raw === null) return { args: [] };
    if (!Array.isArray(raw) || !raw.every((tok) => typeof tok === 'string')) {
        return { error: 'extra_args must be a list of strings' };
    }
    if (raw.length > MAX_EXTRA_ARGS) {
        return { error: `Too many extra arguments (max ${MAX_EXTRA_ARGS})` };
    }
    const args = [];
    let i = 0;
    while (i < raw.length) {
        const token = raw[i++];
        if (!token) continue;
        let option = token;
        let inlineValue = null;
        if (token.startsWith('--') && token.includes('=')) {
            const eq = token.indexOf('=');
            option = token.slice(0, eq);
            inlineValue = token.slice(eq + 1);
        }
        if (!EXTRA_ARG_OPTIONS.has(option)) {
            if (!option.startsWith('-')) {
                return { error: `Unexpected value '${token.slice(0, 60)}' (only options are allowed)` };
            }
            return { error: `yt-dlp option not allowed: ${option.slice(0, 60)}` };
        }
        const valueRe = EXTRA_ARG_OPTIONS.get(option);
        if (valueRe === null) {
            if (inlineValue !== null) return { error: `${option} does not take a value` };
            args.push(option);
            continue;
        }
        let value;
        if (inlineValue !== null) {
            value = inlineValue;
        } else if (i < raw.length) {
            value = raw[i++];
        } else {
            return { error: `${option} requires a value` };
        }
        if (!valueRe.test(value)) {
            return { error: `Invalid value for ${option}: '${value.slice(0, 60)}'` };
        }
        args.push(option, value);
    }
    return { args };
}

const activeJobs = new Map();

function isAllowedHost(hostHeader) {
    if (!hostHeader) return false;
    const norm = hostHeader.trim().toLowerCase();
    return (
        norm === `127.0.0.1:${PORT}` ||
        norm === `localhost:${PORT}` ||
        norm === `[::1]:${PORT}` ||
        norm === '127.0.0.1' ||
        norm === 'localhost' ||
        norm === '[::1]'
    );
}

function isAllowedOrigin(originHeader) {
    if (!originHeader) return true;
    if (/[\r\n\0]/.test(originHeader)) return false;
    return /^moz-extension:\/\/[a-zA-Z0-9._-]+$/i.test(originHeader.trim());
}

function getConfiguredDestination() {
    const home = os.homedir();
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    const candidates = [
        path.join(xdgConfig, 'yt-dlp', 'config'),
        path.join(xdgConfig, 'yt-dlp.conf'),
        path.join(home, '.yt-dlp.conf'),
        '/etc/yt-dlp.conf',
    ];
    for (const cfgPath of candidates) {
        if (!fs.existsSync(cfgPath)) continue;
        try {
            const lines = fs.readFileSync(cfgPath, 'utf8').split(/\r?\n/);
            for (const raw of lines) {
                const line = raw.trim();
                if (!line || line.startsWith('#')) continue;
                const m = line.match(/^(?:-P|--paths)\s+(?:home:)?(?:"([^"]+)"|'([^']+)'|(\S+))/);
                if (m) {
                    const rawVal = m[1] || m[2] || m[3];
                    if (rawVal.startsWith('temp:')) continue;
                    const expanded = rawVal.startsWith('~/') ? path.join(home, rawVal.slice(2)) : rawVal;
                    return expanded.startsWith(home) ? `~${expanded.slice(home.length)}` : expanded;
                }
            }
        } catch {
            // Ignore unreadable config
        }
    }
    return '~/Downloads';
}

function cleanupOldJobs() {
    const now = Date.now();
    for (const [id, job] of activeJobs.entries()) {
        if (job.finishedAt !== null && now - job.finishedAt > FINISHED_RETENTION_MS) {
            activeJobs.delete(id);
        }
    }
}

const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
});

app.use(limiter);
app.use((req, res, next) => {
    if (!isAllowedHost(req.headers.host)) {
        return res.status(403).json({ error: 'Forbidden host header' });
    }
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
        return res.status(403).json({ error: 'Forbidden origin' });
    }
    if (origin) {
        const cleanOrigin = origin.trim().replace(/[\r\n\0]/g, '');
        res.header('Access-Control-Allow-Origin', cleanOrigin);
        res.header('Vary', 'Origin');
    }
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
    }
    if (req.method === 'POST') {
        const ctype = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ctype !== 'application/json') {
            return res.status(415).json({ error: 'Content-Type must be application/json' });
        }
    }
    next();
});
app.use(bodyParser.json({ limit: '64kb' }));

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        service: 'yt-dlp-bridge',
        version: BRIDGE_VERSION,
        platform: process.platform,
        ytdlp_found: true,
        destination: getConfiguredDestination(),
    });
});

app.get('/downloads', (req, res) => {
    cleanupOldJobs();
    const now = Date.now();
    const downloads = Array.from(activeJobs.values()).map((j) => ({
        id: j.id,
        url: j.url,
        title: j.title,
        mode: j.mode,
        percent: j.percent,
        speed: j.speed,
        eta: j.eta,
        size: j.size,
        status: j.status,
        error: j.error,
        filename: j.filename,
        created_at: j.createdAt / 1000,
        finished_at: j.finishedAt !== null ? j.finishedAt / 1000 : null,
        elapsed_since_finished: j.finishedAt !== null ? Number(((now - j.finishedAt) / 1000).toFixed(1)) : null,
    }));
    res.json({ downloads });
});

app.post('/download', (req, res) => {
    const { url, title, mode = 'default', extra_args: rawExtraArgs } = req.body || {};
    if (!url || typeof url !== 'string' || /[\r\n\0]/.test(url)) {
        return res.status(400).json({ error: 'Invalid or missing URL.' });
    }
    if (!Object.hasOwn(MODE_FLAGS, mode)) {
        return res.status(400).json({ error: `Invalid download mode: ${mode}` });
    }
    const extra = validateExtraArgs(rawExtraArgs);
    if (extra.error) {
        return res.status(400).json({ error: `Extra arguments rejected: ${extra.error}` });
    }

    let targetUrl;
    try {
        const parsed = new URL(url.trim());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return res.status(400).json({ error: 'Invalid URL protocol. Only HTTP and HTTPS are supported.' });
        }
        targetUrl = parsed.href;
    } catch {
        return res.status(400).json({ error: 'Invalid URL format.' });
    }

    const jobId = `dl-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const args = ['--newline', ...MODE_FLAGS[mode], ...extra.args, '--', targetUrl];
    const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });

    const job = {
        id: jobId,
        url: targetUrl,
        title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 300) : targetUrl,
        mode,
        percent: 0,
        speed: '',
        eta: '',
        size: '',
        status: 'starting',
        error: '',
        filename: '',
        proc,
        createdAt: Date.now(),
        finishedAt: null,
    };
    activeJobs.set(jobId, job);

    const onOutput = (chunk) => {
        for (const rawLine of chunk.toString('utf8').split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) continue;
            const errMatch = line.match(/^ERROR:\s*(.+)/);
            if (errMatch) {
                job.error = errMatch[1].slice(0, 240);
                continue;
            }
            const prog = line.match(/\[download\]\s+([\d.]+)%\s+of\s+~?\s*([^\s]+)(?:\s+in\s+[^\s]+)?(?:\s+at\s+([^\s]+))?(?:\s+ETA\s+([^\s]+))?/);
            if (prog) {
                job.percent = Math.min(100, Math.max(0, Number(prog[1])));
                if (prog[2] && !/^(?:N\/A|Unknown)$/i.test(prog[2])) job.size = prog[2];
                if (prog[3]) job.speed = prog[3];
                if (prog[4]) job.eta = prog[4];
                if (job.status !== 'cancelled') job.status = 'downloading';
            } else if (/\[(?:Merger|ExtractAudio|VideoRemuxer|VideoConvertor|EmbedSubtitle|Metadata)\]/.test(line)) {
                if (job.status !== 'cancelled') {
                    job.status = 'merging';
                    job.percent = 100;
                }
            }
        }
    };

    proc.stdout.on('data', onOutput);
    proc.stderr.on('data', onOutput);
    proc.on('close', (code) => {
        if (job.status === 'cancelled') {
            job.finishedAt = job.finishedAt || Date.now();
        } else if (code === 0) {
            job.status = 'completed';
            job.percent = 100;
            job.finishedAt = Date.now();
        } else {
            job.status = 'error';
            if (!job.error) job.error = `yt-dlp exited with code ${code}`;
            job.finishedAt = Date.now();
        }
    });

    res.json({ status: 'success', message: `Downloading ${targetUrl}`, job_id: jobId });
});

app.post('/cancel', (req, res) => {
    const { job_id: jobId } = req.body || {};
    if (!jobId || typeof jobId !== 'string') {
        return res.status(400).json({ error: 'Missing job_id' });
    }
    const job = activeJobs.get(jobId);
    if (!job) {
        return res.json({ status: 'not_found', job_id: jobId });
    }
    if (['starting', 'downloading', 'merging'].includes(job.status)) {
        job.status = 'cancelled';
        job.finishedAt = Date.now();
    }
    try {
        job.proc.kill('SIGTERM');
    } catch {
        // Ignore already exited
    }
    res.json({ status: 'cancelled', job_id: jobId });
});

// Lets the popup check the extra-args preference as the user types,
// against the same allowlist /download enforces.
app.post('/validate-args', (req, res) => {
    const { extra_args: rawExtraArgs } = req.body || {};
    const extra = validateExtraArgs(rawExtraArgs);
    if (extra.error) {
        return res.json({ ok: false, error: extra.error });
    }
    res.json({ ok: true, args: extra.args });
});

app.post('/clear', (req, res) => {
    const { job_id: targetId } = req.body || {};
    const terminal = new Set(['completed', 'cancelled', 'error']);
    let clearedCount = 0;
    if (typeof targetId === 'string' && targetId) {
        const job = activeJobs.get(targetId);
        if (job && terminal.has(job.status)) {
            activeJobs.delete(targetId);
            clearedCount = 1;
        }
    } else {
        for (const [id, job] of activeJobs.entries()) {
            if (terminal.has(job.status)) {
                activeJobs.delete(id);
                clearedCount += 1;
            }
        }
    }
    res.json({ status: 'cleared', cleared_count: clearedCount });
});

app.listen(PORT, HOST, () => {
    console.log(`yt-dlp bridge server v${BRIDGE_VERSION} listening at http://${HOST}:${PORT}`);
});
