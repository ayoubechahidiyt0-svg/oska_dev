require('dotenv').config();
const express = require('express');
const multer = require('multer');
const { Client } = require('ssh2');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || '').trim();
const REMOTE_DIR_ENV = (process.env.REMOTE_DIR || 'bots').trim();
const REMOTE_DIR = /^[\w-]+(\/[\w-]+)*$/.test(REMOTE_DIR_ENV) ? REMOTE_DIR_ENV : 'bots';

// لا ننهي العملية عند نقص المتغيرات (يسبب انهيار الدالة على Vercel)، بل نُظهر رسالة واضحة
const MISSING = ['ADMIN_PASSWORD', 'SSH_HOST', 'SSH_USER', 'SSH_PASS'].filter((k) => !process.env[k]);
if (MISSING.length) console.error('متغيرات بيئة ناقصة:', MISSING.join(', '));

// على Vercel المجلد الوحيد القابل للكتابة هو مجلد النظام المؤقت، وحدّ حجم الطلب 4.5MB
const MAX_MB = process.env.VERCEL ? 4 : 50;
const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: MAX_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /\.zip$/i.test(file.originalname)),
});

const NAME_RE = /^[a-z0-9][a-z0-9_-]{1,30}$/;
const ENTRY_RE = /^(?!.*\.\.)[\w./-]+\.js$/;
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

/* ---------- SSH ---------- */

function connect() {
  return new Promise((resolve, reject) => {
    const missingSsh = MISSING.filter((k) => k.startsWith('SSH_'));
    if (missingSsh.length) return reject(new Error('متغيرات SSH ناقصة في الإعدادات: ' + missingSsh.join(', ')));
    const conn = new Client();
    conn
      .on('ready', () => resolve(conn))
      .on('error', reject)
      .connect({
        host: process.env.SSH_HOST,
        port: Number(process.env.SSH_PORT || 22),
        username: process.env.SSH_USER,
        password: process.env.SSH_PASS,
        readyTimeout: 20000,
      });
  });
}

function run(conn, cmd) {
  return new Promise((resolve, reject) => {
    conn.exec(cmd, (err, stream) => {
      if (err) return reject(err);
      let out = '';
      stream.on('data', (d) => (out += d));
      stream.stderr.on('data', (d) => (out += d));
      stream.on('close', (code) => resolve({ code, out: out.replace(ANSI_RE, '') }));
    });
  });
}

// رفع ملف عبر قناة exec (لا يحتاج SFTP)
function put(conn, local, remote) {
  return new Promise((resolve, reject) => {
    conn.exec(`cat > '${remote}'`, (err, stream) => {
      if (err) return reject(err);
      stream.on('data', () => {});
      stream.stderr.on('data', () => {});
      stream.on('close', (code) => (code === 0 ? resolve() : reject(new Error('فشل رفع الملف'))));
      fs.createReadStream(local).on('error', reject).pipe(stream);
    });
  });
}

async function withSSH(fn) {
  const conn = await connect();
  try {
    return await fn(conn);
  } finally {
    conn.end();
  }
}

/* ---------- Express ---------- */

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function auth(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(500).json({ error: 'ADMIN_PASSWORD غير مضبوط في متغيرات البيئة' });
  const given = Buffer.from(req.get('x-admin-password') || '');
  const real = Buffer.from(ADMIN_PASSWORD);
  if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
    return res.status(401).json({ error: 'كلمة سر اللوحة غير صحيحة' });
  }
  next();
}
// فحص بدون كلمة سر: يعرض أسماء المتغيرات الناقصة فقط (بدون قيمها)
app.get('/api/health', (req, res) => res.json({ ok: true, vercel: !!process.env.VERCEL, missing: MISSING }));

app.use('/api', auth);

// للتحقق من كلمة السر فقط (بدون اتصال SSH)
app.get('/api/ping', (req, res) => res.json({ ok: true }));

const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => res.status(500).json({ error: e.message || 'خطأ غير متوقع' }));

const badRequest = (res, msg) => res.status(400).json({ error: msg });

// فحص السيرفر: ما المثبّت عليه؟
app.get(
  '/api/check',
  wrap(async (req, res) => {
    const r = await withSSH((c) =>
      run(
        c,
        'echo "node: $(node -v 2>&1)"; echo "npm: $(npm -v 2>&1)"; ' +
          'echo "pm2: $(command -v pm2 >/dev/null && pm2 -v 2>&1 | tail -n1 || echo missing)"; ' +
          'echo "unzip: $(command -v unzip || echo missing)"; ' +
          'echo "python3: $(command -v python3 || echo missing)"'
      )
    );
    res.json({ output: r.out });
  })
);

// تثبيت pm2 على السيرفر
app.post(
  '/api/setup',
  wrap(async (req, res) => {
    const r = await withSSH((c) => run(c, 'npm i -g pm2 2>&1 | tail -n 6'));
    res.json({ output: r.out });
  })
);

// قائمة البوتات وحالتها
app.get(
  '/api/bots',
  wrap(async (req, res) => {
    const r = await withSSH((c) =>
      run(c, `mkdir -p '${REMOTE_DIR}'; ls -1 '${REMOTE_DIR}'; echo '---PM2---'; pm2 jlist 2>/dev/null`)
    );
    const [dirsPart, pm2Part = ''] = r.out.split('---PM2---');
    const dirs = dirsPart
      .split('\n')
      .map((s) => s.trim())
      .filter((n) => NAME_RE.test(n));

    const procs = {};
    const jsonLine = pm2Part
      .split('\n')
      .reverse()
      .find((l) => l.trim().startsWith('[{') || l.trim() === '[]');
    if (jsonLine) {
      try {
        JSON.parse(jsonLine).forEach((p) => {
          procs[p.name] = {
            status: p.pm2_env.status,
            restarts: p.pm2_env.restart_time,
            memory: p.monit && p.monit.memory,
          };
        });
      } catch (_) {}
    }
    res.json(dirs.map((name) => ({ name, ...(procs[name] || { status: 'stopped' }) })));
  })
);

// رفع بوت جديد (أو تحديث بوت موجود)
app.post(
  '/api/bots',
  upload.single('file'),
  wrap(async (req, res) => {
    const file = req.file;
    try {
      const name = String(req.body.name || '').toLowerCase();
      const entry = String(req.body.entry || 'index.js');
      if (!file) return badRequest(res, 'ارفع ملفاً بصيغة zip');
      if (!NAME_RE.test(name)) return badRequest(res, 'اسم البوت: حروف إنجليزية صغيرة وأرقام و - و _ (من 2 إلى 31 حرفاً)');
      if (!ENTRY_RE.test(entry)) return badRequest(res, 'الملف الرئيسي يجب أن ينتهي بـ .js');

      const dir = `${REMOTE_DIR}/${name}`;
      const log = await withSSH(async (conn) => {
        let out = '';
        const step = async (title, cmd, mustSucceed = true) => {
          const r = await run(conn, cmd);
          out += `== ${title}\n${r.out.trim()}\n`;
          if (mustSucceed && r.code !== 0) throw new Error(`فشلت خطوة: ${title}\n${out}`);
        };

        const hasPm2 = await run(conn, 'command -v pm2');
        if (hasPm2.code !== 0) throw new Error('pm2 غير مثبّت على السيرفر. اضغط زر "تثبيت pm2" أولاً.');

        await step('تجهيز المجلد', `mkdir -p '${dir}'`);
        await put(conn, file.path, `${dir}/bot.zip`);
        out += '== تم رفع الملف\n';
        await step(
          'فك الضغط',
          `cd '${dir}' && (command -v unzip >/dev/null && unzip -oq bot.zip || python3 -m zipfile -e bot.zip .) && rm -f bot.zip`
        );
        // إذا كان البوت داخل مجلد واحد في الـ zip، أخرجه إلى الجذر
        await step(
          'ترتيب الملفات',
          `cd '${dir}' && if [ ! -f package.json ]; then d=$(ls -d */ 2>/dev/null | head -n1); ` +
            `if [ -n "$d" ] && [ -f "$d/package.json" ]; then cp -a "$d". . && rm -rf "$d"; fi; fi; true`
        );
        await step('حفظ الملف الرئيسي', `cd '${dir}' && echo '${entry}' > .entry && [ -f '${entry}' ]`);
        // التثبيت والتشغيل في الخلفية حتى لا ينتهي وقت الطلب على Vercel
        await step(
          'بدء التثبيت والتشغيل في الخلفية',
          `cd '${dir}' && pm2 delete '${name}' >/dev/null 2>&1; rm -f install.log; ` +
            `nohup sh -c "([ -f package.json ] && npm install --omit=dev; pm2 start '${entry}' --name '${name}' && pm2 save) > install.log 2>&1" ` +
            `>/dev/null 2>&1 < /dev/null & echo 'بدأ التثبيت، افتح السجل بعد دقيقة'`
        );
        return out;
      });
      res.json({ ok: true, log });
    } finally {
      if (file) fs.unlink(file.path, () => {});
    }
  })
);

// تشغيل / إيقاف / إعادة تشغيل
app.post(
  '/api/bots/:name/:action',
  wrap(async (req, res) => {
    const { name, action } = req.params;
    if (!NAME_RE.test(name) || !['start', 'stop', 'restart'].includes(action)) return badRequest(res, 'طلب غير صالح');
    const dir = `${REMOTE_DIR}/${name}`;
    const cmds = {
      stop: `pm2 stop '${name}' 2>&1 | tail -n 4`,
      restart: `pm2 restart '${name}' 2>&1 | tail -n 4`,
      start:
        `if pm2 describe '${name}' >/dev/null 2>&1; then pm2 restart '${name}'; ` +
        `else cd '${dir}' && pm2 start "$(cat .entry)" --name '${name}'; fi 2>&1 | tail -n 4`,
    };
    const r = await withSSH((c) => run(c, `${cmds[action]}; pm2 save >/dev/null 2>&1`));
    res.json({ ok: true, output: r.out });
  })
);

// السجل
app.get(
  '/api/bots/:name/logs',
  wrap(async (req, res) => {
    const { name } = req.params;
    if (!NAME_RE.test(name)) return badRequest(res, 'اسم غير صالح');
    const r = await withSSH((c) =>
      run(
        c,
        `(echo '== التثبيت'; tail -n 30 '${REMOTE_DIR}/${name}/install.log' 2>/dev/null; ` +
          `echo '== السجل'; pm2 logs '${name}' --lines 80 --nostream --raw 2>&1 | tail -n 120)`
      )
    );
    res.json({ output: r.out });
  })
);

// حذف بوت
app.delete(
  '/api/bots/:name',
  wrap(async (req, res) => {
    const { name } = req.params;
    if (!NAME_RE.test(name)) return badRequest(res, 'اسم غير صالح');
    await withSSH((c) => run(c, `pm2 delete '${name}' >/dev/null 2>&1; pm2 save >/dev/null 2>&1; rm -rf '${REMOTE_DIR}/${name}'`));
    res.json({ ok: true });
  })
);

app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `حجم الملف أكبر من المسموح (${MAX_MB}MB). احذف مجلد node_modules من الـ zip.` });
  }
  res.status(500).json({ error: (err && err.message) || 'خطأ غير متوقع' });
});

// على Vercel يُصدَّر التطبيق ولا يُستدعى listen
if (!process.env.VERCEL) {
  app.listen(PORT, () => console.log(`المنصة تعمل على http://localhost:${PORT}`));
}
module.exports = app;
