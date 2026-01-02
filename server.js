
require('dotenv').config();
const express = require('express');
const path = require('path');
const helmet = require('helmet');
const morgan = require('morgan');
const bodyParser = require('body-parser');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

const { db, migrate, nowISO, enc, dec } = require('./src/db');
const { authMiddleware, loginHandler } = require('./src/auth');
const { startScheduler, publishDuePosts } = require('./src/scheduler');
const { handleWebhook } = require('./src/webhooks');
const { createPhotoPost, createTextPost, replyToComment, sendMessage } = require('./src/meta');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me';
const WEBHOOK_VERIFY_TOKEN = process.env.WEBHOOK_VERIFY_TOKEN || 'change-me-verify';
const PORT = parseInt(process.env.PORT || '3000', 10);

migrate();

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(helmet({ contentSecurityPolicy: false }));
app.use(morgan('dev'));
app.use('/css', express.static(path.join(__dirname, 'public/css')));
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json({ limit: '1mb' }));
app.use(cookieParser());

app.use(rateLimit({ windowMs: 60 * 1000, limit: 180 }));
app.use(authMiddleware(ADMIN_PASSWORD));

function render(res, title, view, data = {}) {
  res.render(view, data, (err, body) => {
    if (err) return res.status(500).send(err.message);
    res.render('layout', { title, body, notice: data.notice || null });
  });
}

function getActivePageId() {
  const row = db.prepare(`SELECT value FROM app_state WHERE key='active_page_id'`).get();
  return row?.value ? parseInt(row.value, 10) : null;
}
function getActivePage() {
  const id = getActivePageId();
  if (!id) return null;
  return db.prepare(`SELECT * FROM pages WHERE id=?`).get(id);
}

app.get('/health', (req, res) => res.json({ ok: true, time: nowISO() }));

// Login
app.get('/login', (req, res) => res.render('login', { error: null }));
app.post('/login', loginHandler(ADMIN_PASSWORD));
app.get('/logout', (req, res) => {
  res.clearCookie('zaitpro');
  res.redirect('/login');
});

// Dashboard
app.get('/', (req, res) => {
  const active = getActivePage();
  const pageId = active?.id || -1;

  const today = new Date(); today.setHours(0,0,0,0);
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate()+1);

  const postsToday = db.prepare(`
    SELECT COUNT(*) AS c FROM scheduled_posts
    WHERE page_id=? AND created_at >= ? AND created_at < ?
  `).get(pageId, today.toISOString(), tomorrow.toISOString()).c;

  const newComments = db.prepare(`
    SELECT COUNT(*) AS c FROM comments
    WHERE page_id=? AND status='new'
  `).get(pageId).c;

  const newMessages = db.prepare(`
    SELECT COUNT(*) AS c FROM messages m
    JOIN conversations c ON c.id=m.conversation_id
    WHERE c.page_id=? AND m.direction='in' AND m.created_at >= ?
  `).get(pageId, new Date(Date.now()-24*3600*1000).toISOString()).c;

  const nextPosts = db.prepare(`
    SELECT * FROM scheduled_posts
    WHERE page_id=? AND status IN ('scheduled','failed')
    ORDER BY scheduled_at ASC LIMIT 8
  `).all(pageId);

  const notice = !active ? 'لم يتم إضافة/تفعيل صفحة بعد. اذهب إلى "الصفحات" ثم أضف صفحة.' : null;

  render(res, 'لوحة عامة', 'dashboard', {
    notice,
    stats: { postsToday, newComments, newMessages },
    nextPosts
  });
});

// Posts list
app.get('/posts', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages?notice=addpage');
  const posts = db.prepare(`
    SELECT * FROM scheduled_posts WHERE page_id=? ORDER BY scheduled_at DESC
  `).all(active.id);
  render(res, 'المنشورات', 'posts', { posts });
});

app.get('/posts/new', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages?notice=addpage');
  render(res, 'إضافة منشور', 'post_new', {});
});

app.post('/posts/new', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages?notice=addpage');

  const content_text = (req.body.content_text || '').trim();
  const media_url = (req.body.media_url || '').trim();
  const scheduled_at = (req.body.scheduled_at || '').trim();

  const media_type = media_url ? 'image' : 'none';
  const when = scheduled_at ? new Date(scheduled_at).toISOString() : new Date(Date.now() + 10 * 60 * 1000).toISOString(); // temporary; will be redistributed

  db.prepare(`
    INSERT INTO scheduled_posts(page_id, content_text, media_type, media_url, scheduled_at, status, created_at)
    VALUES(?,?,?,?,?,?,?)
  `).run(active.id, content_text, media_type, media_url || null, when, 'scheduled', nowISO());

  res.redirect('/posts');
});

// Distribute times (10/day) in window 10:00-22:00 with 60 min gap
app.post('/posts/distribute', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages?notice=addpage');

  // get today's scheduled posts (by created_at today) that are still scheduled
  const today = new Date(); today.setHours(0,0,0,0);
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate()+1);

  const posts = db.prepare(`
    SELECT * FROM scheduled_posts
    WHERE page_id=? AND created_at >= ? AND created_at < ? AND status='scheduled'
    ORDER BY id ASC LIMIT 10
  `).all(active.id, today.toISOString(), tomorrow.toISOString());

  const startHour = 10, endHour = 22;
  const windowMinutes = (endHour - startHour) * 60;
  const minGap = 60;

  const slots = [];
  let current = 0;
  while (current <= windowMinutes) { slots.push(current); current += minGap; }
  // If not enough slots, reduce gap a bit
  while (slots.length < posts.length) {
    slots.length = 0;
    const gap = Math.max(30, Math.floor(windowMinutes / posts.length));
    current = 0;
    while (current <= windowMinutes) { slots.push(current); current += gap; }
  }

  // pick distinct random slots
  const chosen = [];
  const pool = [...slots];
  while (chosen.length < posts.length && pool.length) {
    const idx = Math.floor(Math.random() * pool.length);
    chosen.push(pool.splice(idx,1)[0]);
  }
  chosen.sort((a,b)=>a-b);

  posts.forEach((p, i) => {
    const minutesFromStart = chosen[i] || (i*minGap);
    const dt = new Date(today);
    dt.setHours(startHour, 0, 0, 0);
    dt.setMinutes(dt.getMinutes() + minutesFromStart);
    db.prepare(`UPDATE scheduled_posts SET scheduled_at=? WHERE id=?`).run(dt.toISOString(), p.id);
  });

  res.redirect('/posts');
});

app.post('/posts/:id/delete', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages');
  db.prepare(`DELETE FROM scheduled_posts WHERE id=? AND page_id=?`).run(req.params.id, active.id);
  res.redirect('/posts');
});

app.post('/posts/:id/retry', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages');
  db.prepare(`UPDATE scheduled_posts SET status='scheduled' WHERE id=? AND page_id=?`).run(req.params.id, active.id);
  res.redirect('/posts');
});

app.post('/posts/:id/publish', async (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages');
  const post = db.prepare(`SELECT * FROM scheduled_posts WHERE id=? AND page_id=?`).get(req.params.id, active.id);
  if (!post) return res.redirect('/posts');

  try {
    const token = dec(active.access_token_enc);
    let out;
    if (post.media_type === 'image' && post.media_url) {
      out = await createPhotoPost({ pageId: active.fb_page_id, pageAccessToken: token, message: post.content_text, imageUrl: post.media_url });
    } else {
      out = await createTextPost({ pageId: active.fb_page_id, pageAccessToken: token, message: post.content_text });
    }
    db.prepare(`UPDATE scheduled_posts SET status='published', fb_post_id=?, fail_reason=NULL WHERE id=?`).run(out.post_id || out.id || null, post.id);
  } catch (e) {
    const reason = e?.response?.data ? JSON.stringify(e.response.data) : (e.message || 'unknown_error');
    db.prepare(`UPDATE scheduled_posts SET status='failed', fail_reason=? WHERE id=?`).run(reason, post.id);
  }

  res.redirect('/posts');
});

// Comments
app.get('/comments', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages?notice=addpage');
  const comments = db.prepare(`
    SELECT * FROM comments WHERE page_id=? ORDER BY created_at DESC LIMIT 200
  `).all(active.id);
  render(res, 'التعليقات', 'comments', { comments });
});

app.post('/comments/:id/reply', async (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages');
  const c = db.prepare(`SELECT * FROM comments WHERE id=? AND page_id=?`).get(req.params.id, active.id);
  if (!c) return res.redirect('/comments');

  const replyText = (req.body.reply_text || c.suggested_reply || '').trim();
  if (!replyText) return res.redirect('/comments');

  try {
    const token = dec(active.access_token_enc);
    await replyToComment({ commentId: c.fb_comment_id, pageAccessToken: token, message: replyText });
    db.prepare(`UPDATE comments SET status='replied', replied_text=? WHERE id=?`).run(replyText, c.id);
  } catch (e) {
    // keep as new
  }
  res.redirect('/comments');
});

app.post('/comments/:id/ignore', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages');
  db.prepare(`UPDATE comments SET status='ignored' WHERE id=? AND page_id=?`).run(req.params.id, active.id);
  res.redirect('/comments');
});

// Inbox
app.get('/inbox', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages?notice=addpage');

  const convos = db.prepare(`
    SELECT * FROM conversations WHERE page_id=? ORDER BY last_message_at DESC LIMIT 100
  `).all(active.id);

  const activeId = req.query.c ? parseInt(req.query.c, 10) : null;
  const activeConvo = activeId ? db.prepare(`SELECT * FROM conversations WHERE id=? AND page_id=?`).get(activeId, active.id) : null;

  const msgs = activeConvo ? db.prepare(`SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at ASC LIMIT 300`).all(activeConvo.id) : [];
  const warn24h = activeConvo ? (Date.now() - new Date(activeConvo.last_message_at).getTime() > 23 * 3600 * 1000) : false;

  const templates = [
    { title: 'ترحيب', reply_text_ar: 'أهلًا وسهلًا 🌿 اكتب محافظتك + الكمية (1/2/5 لتر) لنرسل السعر فورًا.' },
    { title: 'الشحن', reply_text_ar: 'نوصل لكل المحافظات 🚚 اكتب محافظتك والكمية لنحدد التكلفة والمدة.' },
    { title: 'الأسعار', reply_text_ar: 'السعر حسب الحجم 🌿 اختر: 1 لتر / 2 لتر / 5 لتر + محافظتك.' },
    { title: 'واتساب', reply_text_ar: 'تقدر تراسلنا واتساب ✅ (ضع رقمك هنا) وابعت كلمة: زيت.' },
  ];

  render(res, 'الرسائل', 'inbox', { convos, active: activeConvo, msgs, warn24h, templates });
});

app.post('/inbox/send', async (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages');

  const conversation_id = parseInt(req.body.conversation_id, 10);
  const text = (req.body.text || '').trim();

  const convo = db.prepare(`SELECT * FROM conversations WHERE id=? AND page_id=?`).get(conversation_id, active.id);
  if (!convo) return res.redirect('/inbox');

  try {
    const token = dec(active.access_token_enc);
    await sendMessage({ pageAccessToken: token, recipientPsid: convo.psid, text });

    db.prepare(`
      INSERT INTO messages(conversation_id, direction, text, fb_mid, created_at)
      VALUES(?,?,?,?,?)
    `).run(convo.id, 'out', text, null, nowISO());

  } catch (e) {
    // ignore
  }
  res.redirect('/inbox?c=' + convo.id);
});

// Rules
app.get('/rules', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages?notice=addpage');

  const commentRules = db.prepare(`SELECT * FROM comment_rules WHERE page_id=? ORDER BY id DESC`).all(active.id);
  const msgRules = db.prepare(`SELECT * FROM auto_reply_rules WHERE page_id=? ORDER BY id DESC`).all(active.id);

  render(res, 'القواعد', 'rules', { commentRules, msgRules });
});

app.post('/rules/comments/add', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages');

  db.prepare(`
    INSERT INTO comment_rules(page_id, keywords, reply_text_ar, mode, is_enabled, created_at)
    VALUES(?,?,?,?,?,?)
  `).run(active.id, req.body.keywords, req.body.reply_text_ar, req.body.mode || 'suggest', 1, nowISO());

  res.redirect('/rules');
});

app.post('/rules/comments/:id/delete', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages');
  db.prepare(`DELETE FROM comment_rules WHERE id=? AND page_id=?`).run(req.params.id, active.id);
  res.redirect('/rules');
});

app.post('/rules/messages/add', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages');

  db.prepare(`
    INSERT INTO auto_reply_rules(page_id, trigger_type, keywords, reply_text_ar, is_enabled, created_at)
    VALUES(?,?,?,?,?,?)
  `).run(active.id, req.body.trigger_type, req.body.keywords || '', req.body.reply_text_ar, 1, nowISO());

  res.redirect('/rules');
});

app.post('/rules/messages/:id/delete', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages');
  db.prepare(`DELETE FROM auto_reply_rules WHERE id=? AND page_id=?`).run(req.params.id, active.id);
  res.redirect('/rules');
});

// Seed olive oil rules
app.get('/rules/seed', (req, res) => {
  const active = getActivePage();
  if (!active) return res.redirect('/pages?notice=addpage');

  const seedComments = [
    { keywords: 'سعر,بكام,كام', reply: 'السعر حسب الحجم 🌿 قول لنا: 1 لتر / 2 لتر / 5 لتر + محافظتك.' , mode:'suggest'},
    { keywords: 'متوفر,موجود', reply: 'متوفر ✅ تحب أي حجم؟ (1 لتر / 2 لتر / 5 لتر)', mode:'auto'},
    { keywords: 'شحن,توصيل', reply: 'نوصل لكل المحافظات 🚚 اكتب محافظتك والكمية لنحدد التكلفة والمدة.', mode:'suggest'},
    { keywords: 'بلدي,بكر,عصر,عصر اول', reply: 'زيت بكر ممتاز 🌿 عصر أول. تحب الطعم (خفيف) ولا (قوي)؟', mode:'suggest'},
    { keywords: 'واتساب,whatsapp', reply: 'تقدر تراسلنا واتساب ✅ (ضع رقمك هنا) وابعت كلمة: زيت', mode:'suggest'}
  ];
  for (const r of seedComments) {
    db.prepare(`INSERT INTO comment_rules(page_id, keywords, reply_text_ar, mode, is_enabled, created_at) VALUES(?,?,?,?,?,?)`)
      .run(active.id, r.keywords, r.reply, r.mode, 1, nowISO());
  }

  const seedMsgs = [
    { type:'welcome', keywords:'', reply:'أهلًا وسهلًا 🌿 اكتب محافظتك + الكمية (1/2/5 لتر) لنرسل السعر فورًا.' },
    { type:'keyword', keywords:'سعر,بكام,كام', reply:'السعر حسب الحجم 🌿 اختر: 1 لتر / 2 لتر / 5 لتر + محافظتك.' },
    { type:'keyword', keywords:'شحن,توصيل', reply:'نوصل لكل المحافظات 🚚 اكتب محافظتك والكمية لنحدد التكلفة والمدة.' },
    { type:'keyword', keywords:'واتساب,whatsapp', reply:'واتساب للتواصل ✅ (ضع رقمك هنا) وابعت كلمة: زيت' }
  ];
  for (const r of seedMsgs) {
    db.prepare(`INSERT INTO auto_reply_rules(page_id, trigger_type, keywords, reply_text_ar, is_enabled, created_at) VALUES(?,?,?,?,?,?)`)
      .run(active.id, r.type, r.keywords, r.reply, 1, nowISO());
  }

  res.redirect('/rules');
});

// Pages
app.get('/pages', (req, res) => {
  const pages = db.prepare(`SELECT * FROM pages ORDER BY id DESC`).all();
  const activeId = getActivePageId();
  render(res, 'الصفحات', 'pages', { pages, activeId });
});

app.get('/pages/new', (req, res) => render(res, 'إضافة صفحة', 'pages_new', {}));

app.post('/pages/new', (req, res) => {
  const name = (req.body.name || '').trim();
  const fb_page_id = (req.body.fb_page_id || '').trim();
  const access_token = (req.body.access_token || '').trim();
  const copy_rules = req.body.copy_rules === '1';

  const created = nowISO();
  const info = db.prepare(`
    INSERT INTO pages(name, fb_page_id, access_token_enc, created_at)
    VALUES(?,?,?,?)
  `).run(name, fb_page_id, enc(access_token), created);

  const newPageId = info.lastInsertRowid;

  // If first page, activate it
  const activeId = getActivePageId();
  if (!activeId) {
    db.prepare(`UPDATE app_state SET value=? WHERE key='active_page_id'`).run(String(newPageId));
  } else if (copy_rules) {
    // Copy comment rules and message rules from active page
    const fromId = activeId;
    const cRules = db.prepare(`SELECT keywords, reply_text_ar, mode, is_enabled FROM comment_rules WHERE page_id=?`).all(fromId);
    for (const r of cRules) {
      db.prepare(`INSERT INTO comment_rules(page_id, keywords, reply_text_ar, mode, is_enabled, created_at) VALUES(?,?,?,?,?,?)`)
        .run(newPageId, r.keywords, r.reply_text_ar, r.mode, r.is_enabled, nowISO());
    }
    const mRules = db.prepare(`SELECT trigger_type, keywords, reply_text_ar, is_enabled FROM auto_reply_rules WHERE page_id=?`).all(fromId);
    for (const r of mRules) {
      db.prepare(`INSERT INTO auto_reply_rules(page_id, trigger_type, keywords, reply_text_ar, is_enabled, created_at) VALUES(?,?,?,?,?,?)`)
        .run(newPageId, r.trigger_type, r.keywords, r.reply_text_ar, r.is_enabled, nowISO());
    }
  }

  res.redirect('/pages');
});

app.post('/pages/:id/activate', (req, res) => {
  db.prepare(`UPDATE app_state SET value=? WHERE key='active_page_id'`).run(String(req.params.id));
  res.redirect('/pages');
});

app.post('/pages/:id/delete', (req, res) => {
  const id = parseInt(req.params.id, 10);
  // delete dependent records
  db.prepare(`DELETE FROM scheduled_posts WHERE page_id=?`).run(id);
  db.prepare(`DELETE FROM comment_rules WHERE page_id=?`).run(id);
  db.prepare(`DELETE FROM comments WHERE page_id=?`).run(id);
  const convos = db.prepare(`SELECT id FROM conversations WHERE page_id=?`).all(id);
  for (const c of convos) db.prepare(`DELETE FROM messages WHERE conversation_id=?`).run(c.id);
  db.prepare(`DELETE FROM conversations WHERE page_id=?`).run(id);
  db.prepare(`DELETE FROM auto_reply_rules WHERE page_id=?`).run(id);
  db.prepare(`DELETE FROM pages WHERE id=?`).run(id);

  // if deleted active page, clear
  const activeId = getActivePageId();
  if (activeId === id) db.prepare(`UPDATE app_state SET value='' WHERE key='active_page_id'`).run();

  res.redirect('/pages');
});

// Settings & About
app.get('/settings', (req, res) => render(res, 'الإعدادات', 'settings', {}));
app.get('/about', (req, res) => render(res, 'حول', 'about', {}));

// Webhooks (Meta verification)
app.get('/webhooks', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === WEBHOOK_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/webhooks', async (req, res) => {
  // In production you must validate X-Hub-Signature-256 using app secret.
  try { await handleWebhook(req.body); } catch (e) {}
  res.sendStatus(200);
});

// Start scheduler
startScheduler();

app.listen(PORT, () => {
  console.log(`ZaitPro running on http://localhost:${PORT}`);
});
