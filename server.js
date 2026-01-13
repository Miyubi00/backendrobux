require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { createClient } = require('@supabase/supabase-js');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const midtransClient = require('midtrans-client');

const app = express();
app.use(express.json());
app.use(cors());

// Supabase Init
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// Midtrans Init
let snap = new midtransClient.Snap({
    isProduction: false, // Ubah true jika sudah production
    serverKey: process.env.MIDTRANS_SERVER_KEY
});

// Rate Limiter
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 100 });
app.use(limiter);

// --- KONFIGURASI BIAYA ADMIN ---
// Sesuaikan value dengan kebijakan keuntungan Anda
const FEE_CONFIG = {
  qris: { type: 'percent', value: 0.007 }, // 0.7%
  gopay: { type: 'percent', value: 0.02 }, // 2%
  shopeepay: { type: 'percent', value: 0.04 }, // 4%
  dana: { type: 'percent', value: 0.017 }, // 1.7%
  ovo: { type: 'percent', value: 0.017 }, // 1.7%
  // Virtual Account Bank (Flat Rate)
  bca: { type: 'flat', value: 3000 },
  bri: { type: 'flat', value: 3000 },
  bni: { type: 'flat', value: 3000 },
  mandiri: { type: 'flat', value: 3000 },
  permata: { type: 'flat', value: 3000 },
};

// --- HELPER FUNCTIONS ---

const sendDiscordNotify = async (order) => {
  const embed = {
    title: "🚀 Order Robux Baru!",
    color: 5763719,
    fields: [
      { name: "Order ID", value: order.id, inline: true },
      { name: "Username", value: order.roblox_username, inline: true },
      { name: "Robux Amount", value: `${order.robux_amount} R$`, inline: true },
      { name: "Gamepass Price", value: `${order.gamepass_price} R$`, inline: true },
      { name: "Status", value: order.status },
      { name: "Profile", value: `[Link](https://www.roblox.com/users/${order.roblox_user_id}/profile)` }
    ],
    timestamp: new Date().toISOString()
  };
  
  try {
    await axios.post(process.env.DISCORD_WEBHOOK_URL, { embeds: [embed] });
  } catch (err) { console.error("Discord Error", err); }
};

// --- ROUTES ---

// 1. Verify Roblox User
app.post('/api/roblox/verify-user', async (req, res) => {
  const { username } = req.body;
  try {
    const searchRes = await axios.post('https://users.roblox.com/v1/usernames/users', {
      usernames: [username],
      excludeBannedUsers: true
    });

    if (searchRes.data.data.length === 0) {
      return res.status(404).json({ error: "User tidak ditemukan" });
    }

    const user = searchRes.data.data[0];
    const thumbRes = await axios.get(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${user.id}&size=150x150&format=Png&isCircular=true`);
    const avatarUrl = thumbRes.data.data[0].imageUrl;

    res.json({
      id: user.id,
      username: user.name,
      displayName: user.displayName,
      avatar: avatarUrl
    });
  } catch (error) {
    res.status(500).json({ error: "Gagal koneksi ke Roblox API" });
  }
});

// ... (Bagian atas code tetap sama)

// 2. Create Order & Payment (FIXED SPECIFIC PAYMENT)
app.post('/api/order/create', async (req, res) => {
  const schema = z.object({
    username: z.string(),
    userId: z.number(),
    email: z.string().email(),
    amount: z.number().min(100),
    paymentMethod: z.string(),
    whatsapp: z.string().optional(),     // Opsional agar tidak error jika kosong
    gamepassLink: z.string().optional()  // Opsional agar tidak error jika kosong
  });

  const validation = schema.safeParse(req.body);
  if (!validation.success) return res.status(400).json({ error: "Data tidak valid" });

  const { username, userId, email, amount, paymentMethod, whatsapp, gamepassLink } = req.body;
  
  // A. LOGIKA HARGA
  const ROBUX_RATE = 137.5; 
  const basePrice = Math.round(amount * ROBUX_RATE);
  
  // B. HITUNG FEE
  let adminFee = 0;
  const feeRule = FEE_CONFIG[paymentMethod];
  if (feeRule) {
    if (feeRule.type === 'percent') {
      adminFee = Math.round(basePrice * feeRule.value);
    } else if (feeRule.type === 'flat') {
      adminFee = feeRule.value;
    }
  }

  // C. TOTAL BAYAR
  const grossAmount = basePrice + adminFee;
  const gamepassPrice = Math.ceil(amount / 0.7);

  // Simpan ke Supabase
  const { data: order, error } = await supabase
    .from('orders')
    .insert([{
      roblox_username: username,
      roblox_user_id: userId.toString(),
      email,
      whatsapp: whatsapp || '',
      gamepass_link: gamepassLink || '',
      robux_amount: amount,
      gamepass_price: gamepassPrice,
      status: 'PENDING_PEMBAYARAN'
    }])
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });

  // D. MAPPING PAYMENT METHOD (PERBAIKAN DISINI)
  // Kita harus memetakan kode frontend ke kode spesifik Midtrans Snap
  
  let enabledPayments = [];
  let bankTransferConfig = {};

  switch (paymentMethod) {
      // --- E-WALLET & QRIS ---
      case 'qris':
          enabledPayments = ['qris']; // Hapus 'gopay' agar murni QRIS
          break;
      case 'gopay':
          enabledPayments = ['gopay'];
          break;
      case 'shopeepay':
          enabledPayments = ['shopeepay'];
          break;
      // DANA/OVO di Snap Sandbox biasanya via QRIS atau harus diaktivasi khusus. 
      // Kita arahkan ke QRIS agar aman muncul.
      case 'dana':
      case 'ovo':
          enabledPayments = ['qris']; 
          break;

      // --- VIRTUAL ACCOUNT (SPESIFIK) ---
      // Gunakan kode '_va' agar langsung masuk ke bank tersebut tanpa menu pilihan
      case 'bca':
          enabledPayments = ['bca_va'];
          bankTransferConfig = { bank: 'bca', va_number: "12345678911" }; // Opsional VA
          break;
      case 'bri':
          enabledPayments = ['bri_va'];
          bankTransferConfig = { bank: 'bri' };
          break;
      case 'bni':
          enabledPayments = ['bni_va'];
          bankTransferConfig = { bank: 'bni' };
          break;
      case 'permata':
          enabledPayments = ['permata_va'];
          // Permata tidak pakai object 'bank_transfer', dia punya object sendiri 'permata_va'
          break;
      case 'mandiri':
          enabledPayments = ['echannel']; // Mandiri Bill menggunakan 'echannel'
          break;
          
      default:
          enabledPayments = ['other_qris']; // Fallback
  }

  try {
    let parameter = {
        transaction_details: {
            order_id: order.id,
            gross_amount: grossAmount
        },
        customer_details: {
            first_name: username,
            email: email,
            phone: whatsapp // Masukkan WA ke data customer midtrans
        },
        item_details: [
            {
                id: `ROBUX-${amount}`,
                price: basePrice,
                quantity: 1,
                name: `${amount} Robux`
            },
            {
                id: `FEE-${paymentMethod}`,
                price: adminFee,
                quantity: 1,
                name: `Biaya Layanan`
            }
        ],
        enabled_payments: enabledPayments
    };

    // E. INJECT CONFIG KHUSUS
    // Midtrans butuh parameter tambahan di root object untuk bank tertentu
    
    if (paymentMethod === 'bca' || paymentMethod === 'bri' || paymentMethod === 'bni') {
        parameter.bank_transfer = bankTransferConfig;
    }
    
    if (paymentMethod === 'permata') {
        parameter.permata_va = { 
            recipient_name: username, 
        };
    }
    
    if (paymentMethod === 'mandiri') {
        parameter.echannel = { 
            bill_info1: "Topup", 
            bill_info2: "Robux Nexus" 
        };
    }

    console.log("Sending to Midtrans:", JSON.stringify(parameter, null, 2));

    const transaction = await snap.createTransaction(parameter);
    
    res.json({ 
        orderId: order.id, 
        token: transaction.token,
        redirect_url: transaction.redirect_url
    });

  } catch (err) {
      console.error("❌ MIDTRANS ERROR:", err.message);
      if(err.ApiResponse) {
        console.error("👉 Detail:", JSON.stringify(err.ApiResponse, null, 2));
      }
      res.status(500).json({ error: "Gagal membuat transaksi payment gateway" });
  }
});

// 3. Webhook Payment
app.post('/api/payment/webhook', async (req, res) => {
  const notification = req.body;

  try {
      const orderId = notification.order_id;
      const transactionStatus = notification.transaction_status;
      const fraudStatus = notification.fraud_status;

      console.log(`Webhook: Order ${orderId} | Status: ${transactionStatus}`);

      if (transactionStatus == 'capture' || transactionStatus == 'settlement') {
          if (fraudStatus == 'accept' || !fraudStatus) {
              const { data: order } = await supabase
                .from('orders')
                .update({ payment_status: 'PAID', status: 'PENGECEKAN_GAMEPASS' })
                .eq('id', orderId)
                .select().single();
              
              if(order) await sendDiscordNotify(order);
          }
      } else if (transactionStatus == 'cancel' || transactionStatus == 'deny' || transactionStatus == 'expire') {
          await supabase
            .from('orders')
            .update({ payment_status: 'FAILED', status: 'GAGAL' })
            .eq('id', orderId);
      }
      res.status(200).send('OK');
  } catch (err) {
      console.error("Webhook Error", err);
      res.status(500).send('Error');
  }
});

// 4. Status Check
app.get('/api/order/status/:username', async (req, res) => {
  const { username } = req.params;
  const { data, error } = await supabase
    .from('orders')
    .select('*')
    .eq('roblox_username', username)
    .order('created_at', { ascending: false })
    .limit(5);

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));