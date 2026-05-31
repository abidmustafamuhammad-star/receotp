require('dotenv').config();
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const fetch = require('node-fetch');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_PATH = './db';

// ===================== DATABASE =====================
function readDB(file) {
  const fp = path.join(DB_PATH, `${file}.json`);
  if (!fs.existsSync(fp)) return file === 'settings' ? {} : [];
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return file === 'settings' ? {} : []; }
}
function writeDB(file, data) {
  fs.writeFileSync(path.join(DB_PATH, `${file}.json`), JSON.stringify(data, null, 2));
}

// ===================== TELEGRAM =====================
async function sendTG(chatId, text) {
  const s = readDB('settings');
  if (!s.botToken || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${s.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' })
    });
  } catch (e) { console.error('[TG Error]', e.message); }
}
async function notifyOwner(text) { const s = readDB('settings'); await sendTG(s.ownerChatId, text); }
async function notifyChannel(text) { const s = readDB('settings'); await sendTG(s.channelId, text); }

// ===================== SMSCODE.GG =====================
async function smscodeFetch(endpoint, opts = {}) {
  const s = readDB('settings');
  const res = await fetch(`https://api.smscode.gg/v1${endpoint}`, {
    ...opts,
    headers: { 'Authorization': `Bearer ${s.smscodeApiKey}`, 'Content-Type': 'application/json', ...opts.headers }
  });
  return res.json();
}

// ===================== PAKASIR =====================
async function pakasirCreate(orderId, amount, method = 'qris') {
  const s = readDB('settings');
  const res = await fetch(`https://app.pakasir.com/api/transactioncreate/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: s.pakasirSlug, order_id: orderId, amount, api_key: s.pakasirApiKey })
  });
  return res.json();
}
async function pakasirCheck(orderId, amount) {
  const s = readDB('settings');
  const p = new URLSearchParams({ project: s.pakasirSlug, order_id: orderId, amount: String(amount), api_key: s.pakasirApiKey });
  const res = await fetch(`https://app.pakasir.com/api/transactiondetail?${p}`);
  return res.json();
}

// ===================== MIDDLEWARE =====================
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));
app.use(session({
  secret: process.env.SESSION_SECRET || 'receotp-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 86400000 }
}));

app.use((req, res, next) => {
  const s = readDB('settings');
  const skip = req.path.startsWith('/api/auth') || req.path.startsWith('/api/admin') || req.path === '/api/webhook/pakasir' || req.path === '/api/testimonials';
  if (s.maintenance && !skip) {
    if (req.session?.user?.role === 'owner') return next();
    if (req.path.startsWith('/api/')) return res.json({ success: false, error: s.maintenanceMessage || 'Website sedang maintenance.' });
  }
  next();
});

function auth(req, res, next) {
  if (!req.session?.user) return res.json({ success: false, error: 'Login terlebih dahulu.' });
  next();
}
function owner(req, res, next) {
  if (req.session?.user?.role !== 'owner') return res.json({ success: false, error: 'Akses ditolak.' });
  next();
}

// ===================== AUTH =====================
app.post('/api/auth/register', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.json({ success: false, error: 'Username & password wajib diisi.' });
  if (username.length < 3) return res.json({ success: false, error: 'Username minimal 3 karakter.' });
  if (password.length < 6) return res.json({ success: false, error: 'Password minimal 6 karakter.' });
  const users = readDB('users');
  if (users.find(u => u.username.toLowerCase() === username.toLowerCase()))
    return res.json({ success: false, error: 'Username sudah dipakai.' });
  const hashed = await bcrypt.hash(password, 10);
  const isFirstUser = users.length === 0;
  const u = { id: uuidv4(), username, password: hashed, balance: 0, role: isFirstUser ? 'owner' : 'user', createdAt: new Date().toISOString() };
  users.push(u);
  writeDB('users', users);
  req.session.user = { id: u.id, username, role: u.role };
  res.json({ success: true, data: { id: u.id, username, role: u.role, balance: 0 } });
});

app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  const users = readDB('users');
  const u = users.find(u => u.username.toLowerCase() === username?.toLowerCase());
  if (!u || !await bcrypt.compare(password, u.password))
    return res.json({ success: false, error: 'Username atau password salah.' });
  req.session.user = { id: u.id, username: u.username, role: u.role };
  res.json({ success: true, data: { id: u.id, username: u.username, role: u.role, balance: u.balance } });
});

app.post('/api/auth/logout', (req, res) => { req.session.destroy(); res.json({ success: true }); });

app.get('/api/auth/me', auth, (req, res) => {
  const users = readDB('users');
  const u = users.find(u => u.id === req.session.user.id);
  if (!u) return res.json({ success: false, error: 'User tidak ditemukan.' });
  res.json({ success: true, data: { id: u.id, username: u.username, role: u.role, balance: u.balance } });
});

// ===================== CATALOG =====================
app.get('/api/catalog/countries', auth, async (req, res) => {
  try { res.json(await smscodeFetch('/catalog/countries')); }
  catch (e) { res.json({ success: false, error: e.message }); }
});

app.get('/api/catalog/services', auth, async (req, res) => {
  try {
    const qs = req.query.country_id ? `?country_id=${req.query.country_id}` : '';
    res.json(await smscodeFetch(`/catalog/services${qs}`));
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.get('/api/catalog/products', auth, async (req, res) => {
  try {
    const params = new URLSearchParams(req.query);
    const data = await smscodeFetch(`/catalog/products?${params}`);
    const s = readDB('settings');
    const markup = parseFloat(s.markup) || 0;
    if (data.success && markup > 0) {
      data.data = data.data.map(p => ({ ...p, original_price: p.price, price: Math.ceil(p.price * (1 + markup / 100)) }));
    }
    res.json(data);
  } catch (e) { res.json({ success: false, error: e.message }); }
});

// ===================== ORDERS =====================
app.post('/api/orders/create', auth, async (req, res) => {
  const { product_id } = req.body;
  const users = readDB('users');
  const ui = users.findIndex(u => u.id === req.session.user.id);
  if (ui === -1) return res.json({ success: false, error: 'User tidak ditemukan.' });
  const s = readDB('settings');
  const markup = parseFloat(s.markup) || 0;

  let product;
  try {
    const pd = await smscodeFetch(`/catalog/products?limit=10000`);
    product = pd.data?.find(p => p.id == product_id);
  } catch (e) { return res.json({ success: false, error: 'Gagal fetch produk.' }); }
  if (!product) return res.json({ success: false, error: 'Produk tidak ditemukan.' });

  const finalPrice = Math.ceil(product.price * (1 + markup / 100));
  if (users[ui].balance < finalPrice)
    return res.json({ success: false, error: `Saldo tidak cukup. Butuh Rp ${finalPrice.toLocaleString('id-ID')}, saldo kamu Rp ${users[ui].balance.toLocaleString('id-ID')}.` });

  let orderRes;
  try {
    orderRes = await smscodeFetch('/orders/create', {
      method: 'POST',
      body: JSON.stringify({ product_id: parseInt(product_id), quantity: 1 })
    });
  } catch (e) { return res.json({ success: false, error: 'Gagal koneksi ke provider.' }); }

  if (!orderRes.success || !orderRes.data?.orders?.length)
    return res.json({ success: false, error: 'Gagal buat order: ' + (orderRes.error?.message || 'Unknown') });

  const order = orderRes.data.orders[0];
  users[ui].balance -= finalPrice;
  writeDB('users', users);

  const transactions = readDB('transactions');
  const tx = {
    id: uuidv4(), userId: users[ui].id, username: users[ui].username,
    type: 'order', amount: finalPrice, status: order.status,
    smscodeOrderId: order.id, productId: product_id, productName: product.name,
    phoneNumber: order.phone_number, otpCode: null, otpMessage: null,
    expiresAt: order.expires_at, createdAt: new Date().toISOString(), completedAt: null
  };
  transactions.push(tx);
  writeDB('transactions', transactions);

  await notifyOwner(`🛒 <b>ORDER BARU</b>\n👤 User: ${users[ui].username}\n📦 Produk: ${product.name}\n📱 Nomor: ${order.phone_number}\n💰 Harga: Rp ${finalPrice.toLocaleString('id-ID')}\n⏰ Expired: ${new Date(order.expires_at).toLocaleString('id-ID')}`);

  res.json({ success: true, data: { ...order, txId: tx.id, finalPrice, productName: product.name } });
});

app.get('/api/orders/:smscodeId/status', auth, async (req, res) => {
  try {
    const data = await smscodeFetch(`/orders/${req.params.smscodeId}`);
    if (data.success && data.data?.status === 'OTP_RECEIVED') {
      const transactions = readDB('transactions');
      const ti = transactions.findIndex(t => String(t.smscodeOrderId) === String(req.params.smscodeId) && t.userId === req.session.user.id);
      if (ti !== -1 && !transactions[ti].otpCode) {
        transactions[ti].otpCode = data.data.otp_code;
        transactions[ti].otpMessage = data.data.otp_message;
        transactions[ti].status = 'OTP_RECEIVED';
        writeDB('transactions', transactions);
        const tx = transactions[ti];
        const msg = `📨 <b>OTP DITERIMA</b>\n👤 User: ${tx.username}\n📱 Nomor: ${tx.phoneNumber}\n📦 Produk: ${tx.productName}\n🔑 OTP: <code>${data.data.otp_code}</code>\n💬 Pesan: ${data.data.otp_message}`;
        await notifyOwner(msg);
        await notifyChannel(msg);
      }
    }
    res.json(data);
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post('/api/orders/cancel', auth, async (req, res) => {
  const { smscodeOrderId, txId } = req.body;
  const cancelRes = await smscodeFetch('/orders/cancel', { method: 'POST', body: JSON.stringify({ id: parseInt(smscodeOrderId) }) });
  if (!cancelRes.success) return res.json(cancelRes);
  const transactions = readDB('transactions');
  const ti = transactions.findIndex(t => t.id === txId && t.userId === req.session.user.id);
  if (ti !== -1) {
    const tx = transactions[ti];
    transactions[ti].status = 'CANCELED';
    writeDB('transactions', transactions);
    const users = readDB('users');
    const ui = users.findIndex(u => u.id === req.session.user.id);
    users[ui].balance += tx.amount;
    writeDB('users', users);
    await notifyOwner(`❌ <b>ORDER DIBATALKAN</b>\n👤 User: ${tx.username}\n📱 Nomor: ${tx.phoneNumber}\n💰 Refund: Rp ${tx.amount.toLocaleString('id-ID')}`);
  }
  res.json(cancelRes);
});

app.post('/api/orders/finish', auth, async (req, res) => {
  const { smscodeOrderId, txId } = req.body;
  const finishRes = await smscodeFetch('/orders/finish', { method: 'POST', body: JSON.stringify({ id: parseInt(smscodeOrderId) }) });
  if (finishRes.success) {
    const transactions = readDB('transactions');
    const ti = transactions.findIndex(t => t.id === txId);
    if (ti !== -1) {
      transactions[ti].status = 'COMPLETED';
      transactions[ti].completedAt = new Date().toISOString();
      writeDB('transactions', transactions);
      const tx = transactions[ti];
      await notifyChannel(`✅ <b>ORDER SELESAI</b>\n📦 Produk: ${tx.productName}\n📱 Nomor ${tx.phoneNumber} berhasil terima OTP!\n⭐ Yuk kirim testimonimu!`);
    }
  }
  res.json(finishRes);
});

app.post('/api/orders/resend', auth, async (req, res) => {
  const data = await smscodeFetch('/orders/resend', { method: 'POST', body: JSON.stringify({ id: parseInt(req.body.smscodeOrderId) }) });
  res.json(data);
});

app.get('/api/transactions', auth, (req, res) => {
  const transactions = readDB('transactions');
  const data = transactions.filter(t => t.userId === req.session.user.id).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 50);
  res.json({ success: true, data });
});

// ===================== DEPOSIT =====================
app.post('/api/deposit/create', auth, async (req, res) => {
  const { amount, method = 'qris' } = req.body;
  const s = readDB('settings');
  const minDep = parseInt(s.minDeposit) || 10000;
  const num = parseInt(amount);
  if (!num || num < minDep) return res.json({ success: false, error: `Minimal deposit Rp ${minDep.toLocaleString('id-ID')}.` });

  const orderId = `DEP-${Date.now()}-${req.session.user.id.slice(0, 6)}`;
  try {
    const pak = await pakasirCreate(orderId, num, method);
    if (!pak.payment) return res.json({ success: false, error: 'Gagal buat transaksi Pakasir.' });

    let qrImage = null;
    if (method === 'qris' && pak.payment.payment_number) {
      qrImage = await QRCode.toDataURL(pak.payment.payment_number);
    }

    const transactions = readDB('transactions');
    const tx = {
      id: uuidv4(), userId: req.session.user.id, username: req.session.user.username,
      type: 'deposit', amount: num, fee: pak.payment.fee, totalPayment: pak.payment.total_payment,
      status: 'pending', pakasirOrderId: orderId, paymentMethod: method,
      paymentNumber: pak.payment.payment_number, qrImage,
      expiresAt: pak.payment.expired_at, createdAt: new Date().toISOString(), completedAt: null
    };
    transactions.push(tx);
    writeDB('transactions', transactions);

    await notifyOwner(`💳 <b>DEPOSIT REQUEST</b>\n👤 User: ${req.session.user.username}\n💰 Nominal: Rp ${num.toLocaleString('id-ID')}\n📋 Metode: ${method.toUpperCase()}\n🆔 Order: ${orderId}`);
    res.json({ success: true, data: tx });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.get('/api/deposit/:txId/status', auth, async (req, res) => {
  const transactions = readDB('transactions');
  const ti = transactions.findIndex(t => t.id === req.params.txId && t.userId === req.session.user.id);
  if (ti === -1) return res.json({ success: false, error: 'Transaksi tidak ditemukan.' });
  const tx = transactions[ti];
  if (tx.status === 'completed') return res.json({ success: true, data: tx });
  try {
    const pak = await pakasirCheck(tx.pakasirOrderId, tx.amount);
    if (pak.transaction?.status === 'completed') {
      const users = readDB('users');
      const ui = users.findIndex(u => u.id === req.session.user.id);
      users[ui].balance += tx.amount;
      writeDB('users', users);
      transactions[ti].status = 'completed';
      transactions[ti].completedAt = new Date().toISOString();
      writeDB('transactions', transactions);
      await notifyOwner(`✅ <b>DEPOSIT BERHASIL</b>\n👤 User: ${tx.username}\n💰 Rp ${tx.amount.toLocaleString('id-ID')}\n💳 ${tx.paymentMethod?.toUpperCase()}`);
      await notifyChannel(`💰 <b>DEPOSIT BERHASIL</b>\n👤 ${tx.username}\n💰 Rp ${tx.amount.toLocaleString('id-ID')}`);
    }
    res.json({ success: true, data: transactions[ti] });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post('/api/webhook/pakasir', async (req, res) => {
  const { order_id, amount, status } = req.body;
  if (status !== 'completed') return res.json({ received: true });
  const transactions = readDB('transactions');
  const ti = transactions.findIndex(t => t.pakasirOrderId === order_id);
  if (ti === -1 || transactions[ti].status === 'completed') return res.json({ received: true });
  const tx = transactions[ti];
  const pak = await pakasirCheck(order_id, amount);
  if (pak.transaction?.status !== 'completed') return res.json({ received: true });
  const users = readDB('users');
  const ui = users.findIndex(u => u.id === tx.userId);
  if (ui === -1) return res.json({ received: true });
  users[ui].balance += tx.amount;
  writeDB('users', users);
  transactions[ti].status = 'completed';
  transactions[ti].completedAt = new Date().toISOString();
  writeDB('transactions', transactions);
  await notifyOwner(`✅ <b>[WEBHOOK] DEPOSIT CONFIRMED</b>\n👤 User: ${tx.username}\n💰 Rp ${tx.amount.toLocaleString('id-ID')}`);
  res.json({ received: true });
});

// ===================== TESTIMONIAL =====================
app.get('/api/testimonials', (req, res) => {
  const t = readDB('testimonials');
  res.json({ success: true, data: t.slice(-20).reverse() });
});

app.post('/api/testimonials', auth, async (req, res) => {
  const { message, rating } = req.body;
  if (!message?.trim()) return res.json({ success: false, error: 'Pesan tidak boleh kosong.' });
  const t = readDB('testimonials');
  const entry = {
    id: uuidv4(), userId: req.session.user.id, username: req.session.user.username,
    message: message.trim(), rating: Math.min(5, Math.max(1, parseInt(rating) || 5)),
    createdAt: new Date().toISOString()
  };
  t.push(entry);
  writeDB('testimonials', t);
  const stars = '⭐'.repeat(entry.rating);
  await notifyChannel(`${stars} <b>TESTIMONI BARU</b>\n👤 ${entry.username}\n💬 "${entry.message}"\n📅 ${new Date().toLocaleString('id-ID')}`);
  res.json({ success: true, data: entry });
});

// ===================== ADMIN =====================
app.get('/api/admin/stats', owner, (req, res) => {
  const users = readDB('users');
  const transactions = readDB('transactions');
  const settings = readDB('settings');
  res.json({
    success: true,
    data: {
      totalUsers: users.filter(u => u.role !== 'owner').length,
      totalDeposit: transactions.filter(t => t.type === 'deposit' && t.status === 'completed').reduce((s, t) => s + t.amount, 0),
      totalOrders: transactions.filter(t => t.type === 'order').length,
      pendingDeposit: transactions.filter(t => t.type === 'deposit' && t.status === 'pending').length,
      maintenance: settings.maintenance || false,
      markup: settings.markup || 0
    }
  });
});

app.get('/api/admin/users', owner, (req, res) => {
  const users = readDB('users');
  res.json({ success: true, data: users.map(u => ({ ...u, password: undefined })) });
});

app.post('/api/admin/balance', owner, (req, res) => {
  const { userId, amount, type } = req.body;
  const users = readDB('users');
  const ui = users.findIndex(u => u.id === userId);
  if (ui === -1) return res.json({ success: false, error: 'User tidak ditemukan.' });
  const num = parseInt(amount);
  if (type === 'add') users[ui].balance += num;
  else if (type === 'deduct') users[ui].balance = Math.max(0, users[ui].balance - num);
  writeDB('users', users);
  const transactions = readDB('transactions');
  transactions.push({
    id: uuidv4(), userId: users[ui].id, username: users[ui].username,
    type: type === 'add' ? 'manual_add' : 'manual_deduct',
    amount: num, status: 'completed', createdAt: new Date().toISOString()
  });
  writeDB('transactions', transactions);
  res.json({ success: true, data: { balance: users[ui].balance } });
});

app.post('/api/admin/maintenance', owner, (req, res) => {
  const s = readDB('settings');
  s.maintenance = !!req.body.status;
  if (req.body.message) s.maintenanceMessage = req.body.message;
  writeDB('settings', s);
  res.json({ success: true, data: { maintenance: s.maintenance } });
});

app.get('/api/admin/settings', owner, (req, res) => {
  res.json({ success: true, data: readDB('settings') });
});

app.post('/api/admin/settings', owner, (req, res) => {
  const s = readDB('settings');
  const allowed = ['markup', 'minDeposit', 'botToken', 'ownerChatId', 'channelId', 'pakasirSlug', 'pakasirApiKey', 'smscodeApiKey', 'maintenanceMessage'];
  allowed.forEach(k => { if (req.body[k] !== undefined) s[k] = req.body[k]; });
  writeDB('settings', s);
  res.json({ success: true });
});

app.get('/api/admin/transactions', owner, (req, res) => {
  const transactions = readDB('transactions');
  res.json({ success: true, data: transactions.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 200) });
});

app.get('/api/admin/api-balance', owner, async (req, res) => {
  try { res.json(await smscodeFetch('/balance')); }
  catch (e) { res.json({ success: false, error: e.message }); }
});

app.delete('/api/admin/users/:userId', owner, (req, res) => {
  const users = readDB('users');
  const filtered = users.filter(u => u.id !== req.params.userId);
  writeDB('users', filtered);
  res.json({ success: true });
});

// ===================== INIT & START =====================
if (!fs.existsSync(DB_PATH)) fs.mkdirSync(DB_PATH);
['users', 'transactions', 'testimonials'].forEach(f => {
  if (!fs.existsSync(`${DB_PATH}/${f}.json`)) writeDB(f, []);
});
if (!fs.existsSync(`${DB_PATH}/settings.json`)) writeDB('settings', {
  maintenance: false,
  maintenanceMessage: 'Website sedang dalam perbaikan. Silakan coba beberapa saat lagi.',
  markup: 10,
  minDeposit: 10000,
  botToken: '',
  ownerChatId: '',
  channelId: '',
  pakasirSlug: '',
  pakasirApiKey: '',
  smscodeApiKey: ''
});

app.listen(PORT, () => {
  console.log(`
 ██████╗ ███████╗ ██████╗███████╗ ██████╗ ████████╗██████╗ 
 ██╔══██╗██╔════╝██╔════╝██╔════╝██╔═══██╗╚══██╔══╝██╔══██╗
 ██████╔╝█████╗  ██║     █████╗  ██║   ██║   ██║   ██████╔╝
 ██╔══██╗██╔══╝  ██║     ██╔══╝  ██║   ██║   ██║   ██╔═══╝ 
 ██║  ██║████paymep███╗╚██████╗███████╗╚██████╔╝   ██║   ██║     
 ╚═╝  ╚═╝╚══════╝ ╚═════╝╚══════╝ ╚═════╝    ╚═╝   ╚═╝     

 🚀 Server running on port ${PORT}
 📦 DB     : Local JSON
 💳 Payment: gateway
 📱 Provider: Rahasia
`);
});
