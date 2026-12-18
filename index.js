require('dotenv').config();
const { Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, Options, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle, AttachmentBuilder } = require('discord.js');
const mongoose = require('mongoose');
const axios = require('axios');
axios.defaults.timeout = 15000; // 15 detik — cegah request macet tanpa batas waktu yang bikin "Sending Command..." tidak pernah selesai
const User = require('./models/User');
const Store = require('./models/Store');
const RobuxRate = require('./models/RobuxRate');
const Partner = require('./models/Partner'); // <--- TAMBAHKAN INI
const TicketConfig = require('./models/TicketConfig'); // <--- TAMBAHAN TICKET
const Ticket = require('./models/Ticket');             // <--- TAMBAHAN TICKET
const Restock = require('./models/Restock');            // <--- TAMBAHAN RESTOCK
const InvoiceTracker = require('./models/InvoiceTracker'); // <--- TAMBAHAN PANEL STOCK
const PanelStock = require('./models/PanelStock');          // <--- TAMBAHAN PANEL STOCK
const TicketVouch = require('./models/TicketVouch');         // <--- TAMBAHAN VOUCH TRACKING (per-ticket, BUKAN global)
// --- FITUR OTOMATIS BARU (folder fitur/): riwayat, eligible borongan, stok/PO, pembayaran, payout, laporan ---
const Transaction = require('./models/Transaction');
const BotState = require('./models/BotState');
const InvoiceRecord = require('./models/InvoiceRecord');
const PayoutPlan = require('./models/PayoutPlan');
const StockReminder = require('./models/StockReminder');
const DailyStat = require('./models/DailyStat');
const InvoiceDraft = require('./models/InvoiceDraft');
const setupFitur = require('./fitur');
let FX = null; // diisi di bagian paling bawah file (setelah semua fungsi siap)

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers,
    ],
    // === OPTIMASI RAM 0.25GB ===
    makeCache: Options.cacheWithLimits({
        ...Options.DefaultMakeCacheSettings,
        MessageManager: 10,
        PresenceManager: 0,
        VoiceStateManager: 0,
        ThreadManager: 0,
        ReactionManager: 0,
        GuildInviteManager: 0,
        GuildMemberManager: 50,
        UserManager: 50
    }),
    sweepers: {
        messages: { interval: 300, lifetime: 600 },
        users: { interval: 600, filter: () => (user) => user.bot && user.id !== client.user?.id }
    }
});

// =====================================================================
// === TICKET CATEGORY SYSTEM (5 KATEGORI + AUTO NAIK ANTRIAN) ===
// =====================================================================
// Urutan PENTING: index 0 = kategori paling atas (Ticket 1), dst.
const TICKET_CATEGORY_IDS = [
    '1488785950011166790', // Ticket 1 (Utama)
    '1522155806475419788', // Ticket 2 (Backup)
    '1545837833145679973', // Ticket 3 (Backup 2)
    '1563087054798196846', // Ticket 4 (BARU)
    '1563087326303887390'  // Ticket 5 (BARU)
];
const TICKET_CATEGORY_LIMIT = 50; // batas maksimal channel per kategori dari Discord
const TICKET_STAFF_ROLES = ['1489612423521374309', '1489612221544665231', '1519076541055897670']; // Owner, Handler, Partner

// Channel tiket yang sedang dalam proses close (jangan dipindah-pindah)
const closingTicketChannels = new Set();

// --- KUNCI ANTRIAN (MUTEX) ---
// Semua proses "buka tiket" dan "geser antrian" lewat kunci ini satu per satu,
// jadi tidak akan pernah tabrakan (misal: bot lagi mindahin channel, lalu ada yang open tiket).
let ticketLockChain = Promise.resolve();
let ticketLockWaiting = 0; // jumlah form yang sedang antre / diproses (untuk info "antrean ke-N")
function withTicketLock(task, maxHoldMs = 10000) {
    ticketLockWaiting++;
    let markStarted;
    const started = new Promise(r => { markStarted = r; });
    const turn = () => { markStarted(); return task(); };
    const run = ticketLockChain.then(turn, turn);
    run.then(() => { ticketLockWaiting--; }, () => { ticketLockWaiting--; });
    // Antrean berikutnya lanjut setelah tugas ini selesai ATAU paling lama maxHoldMs (10 dtk) SEJAK GILIRANNYA DIMULAI.
    // (Satu tugas yang macet — mis. Discord/Roblox lambat di VPS gratis — tidak boleh membekukan semua tiket.)
    // Penting: hitungan 10 dtk dimulai saat giliran tiba, BUKAN saat masuk antrean — kalau tidak, antrean panjang
    // (>10 dtk) berhenti berurutan & semua channel dibuat bersamaan (kategori kelebihan isi -> "gagal").
    ticketLockChain = Promise.race([run.catch(() => {}), started.then(() => new Promise(r => setTimeout(r, maxHoldMs)))]);
    return run;
}

// Pesan ke pembeli kalau tiket TIDAK bisa dibuat karena gangguan (Discord / server / kategori penuh).
// Sengaja TIDAK menyebut error/Discord — pembeli cukup tahu tiket sedang ditutup (detail error tetap di log bot).
const TICKET_LABEL = { community: 'Robux Community', robux_plus: 'Robux Send Plus', support: 'Support', vilog: 'Robux Vilog', gamepass: 'Robux Gamepass', gig: 'Gift In-Game', limited: 'Limited Item', mm: 'Middleman' };
// KHUSUS database (MongoDB) putus: tiket ditutup SEMENTARA, pembeli diminta konfirmasi ke admin.
// (War penuh / Disable / gangguan Discord tetap memakai ticketClosedReply / pesan "stok habis")
function ticketPausedReply(type) {
    return `⏳ **Tiket ${TICKET_LABEL[type] || 'ini'} ditutup sementara.**\nSilakan konfirmasi ke admin ya!`;
}
function ticketClosedReply(type) {
    if (type === 'mm') return '❌ **Tiket Middleman sudah ditutup untuk sementara.**\nSilakan pantau pengumuman (announce) untuk info selanjutnya ya!';
    if (type === 'support') return '❌ **Support Ticket sedang ditutup untuk sementara.**\nSilakan coba lagi nanti atau pantau pengumuman (announce) ya!';
    const label = TICKET_LABEL[type] || 'ini';
    return `❌ **Tiket ${label} sudah ditutup karena stok sudah habis.**\nSilakan tunggu stok selanjutnya di pengumuman (announce) ya!`;
}

// Cari kategori PERTAMA (paling atas) yang masih punya slot.
// Karena auto-geser selalu menjaga kategori atas tetap penuh, ini otomatis jatuh ke posisi antrian yang benar.
async function pickTicketCategory(guild, skip = null) {
    for (const catId of TICKET_CATEGORY_IDS) {
        if (skip?.has(catId)) continue; // Discord bilang kategori ini sudah penuh
        let cat = guild.channels.cache.get(catId);
        if (!cat) {
            cat = await guild.channels.fetch(catId).catch(err => {
                console.error(`DEBUG: Gagal fetch kategori tiket ${catId}:`, err.message);
                return null;
            });
        }
        if (!cat) continue;
        if (cat.children.cache.size < TICKET_CATEGORY_LIMIT) return cat.id;
    }
    return null; // semua kategori penuh
}

// Geser antrian: channel PALING AWAL dibuka di kategori bawah naik ke slot kosong di kategori atas,
// beruntun (2 -> 1, 3 -> 2, 4 -> 3, 5 -> 4) sampai kategori atas penuh lagi.
async function rebalanceTicketCategories(guild) {
    const cats = TICKET_CATEGORY_IDS.map(id => guild.channels.cache.get(id)).filter(Boolean);
    if (cats.length < 2) return;

    // Hanya channel yang tercatat sebagai tiket di DB yang boleh dipindah
    let ticketIds;
    try {
        ticketIds = new Set((await Ticket.find({}, 'channelId').lean()).map(t => t.channelId));
    } catch (e) {
        console.error('❌ Rebalance tiket: gagal baca DB:', e.message);
        return;
    }

    const isMovable = (c) => c.type === 0 && ticketIds.has(c.id) && !closingTicketChannels.has(c.id);
    let moved = 0;

    for (let i = 0; i < cats.length - 1; i++) {
        const target = cats[i];
        let guard = 0;

        while (target.children.cache.size < TICKET_CATEGORY_LIMIT && guard++ < TICKET_CATEGORY_LIMIT) {
            // Ambil channel paling awal dibuka dari kategori terdekat di bawahnya yang masih ada isinya
            let candidate = null;
            for (let j = i + 1; j < cats.length && !candidate; j++) {
                const list = [...cats[j].children.cache.filter(isMovable).values()]
                    .sort((a, b) => a.createdTimestamp - b.createdTimestamp);
                if (list.length) candidate = list[0];
            }
            if (!candidate) return finishRebalance(moved); // kategori bawah sudah kosong semua

            try {
                await candidate.setParent(target.id, { lockPermissions: false }); // izin per-channel tetap utuh
                // Taruh di paling bawah kategori tujuan (karena dia antrian setelah channel yang sudah ada)
                const siblings = guild.channels.cache.filter(c => c.parentId === target.id && [0, 5].includes(c.type));
                await candidate.setPosition(siblings.size - 1).catch(() => {});
                moved++;
            } catch (err) {
                console.error(`⚠️ Gagal memindah ${candidate.name} ke ${target.name}:`, err.message);
                ticketIds.delete(candidate.id); // lewati channel ini, jangan sampai loop terus
            }
        }
    }
    finishRebalance(moved);
}
function finishRebalance(moved) {
    if (moved > 0) console.log(`✅ Auto-geser antrian tiket: ${moved} channel dinaikkan.`);
}

// Jadwalkan geser antrian (didebounce, biar close beruntun cuma diproses sekali)
const pendingRebalance = new Set();
function scheduleTicketRebalance(guild, delayMs = 1500) {
    if (!guild || pendingRebalance.has(guild.id)) return;
    pendingRebalance.add(guild.id);
    setTimeout(() => {
        // Saat banyak orang sedang membuat tiket (war), geser antrian DITUNDA supaya tidak memperlambat tiket baru
        if (ticketLockWaiting > 0) {
            pendingRebalance.delete(guild.id);
            return scheduleTicketRebalance(guild, 15000);
        }
        withTicketLock(async () => {
            pendingRebalance.delete(guild.id); // close baru selama proses berjalan -> dijadwalkan ulang
            await rebalanceTicketCategories(guild);
        }).catch(e => console.error('❌ Error rebalance tiket:', e));
    }, delayMs);
}

const MONGO_OPTS = {
    maxPoolSize: 20,                 // batasi koneksi paralel (default 100, kebesaran untuk RAM 256MB)
    minPoolSize: 1,
    serverSelectionTimeoutMS: 8000,  // GAGAL CEPAT kalau MongoDB tidak bisa dihubungi, bukan nunggu tanpa batas
    socketTimeoutMS: 20000           // GAGAL CEPAT kalau query macet di tengah jalan
};
mongoose.connect(process.env.MONGODB_URI, MONGO_OPTS)
    .then(async () => {
        console.log('📂 Database MongoDB Tersambung!');
        // Initialize default robux rates jika belum ada
        const defaults = [
            { type: 'community', rate: 108 },
            { type: 'gamepass_after', rate: 110 },
            { type: 'gamepass_before', rate: 77 },
            { type: 'gig', rate: 77 },
            { type: 'vilog', rate: 70000 },
            { type: 'robux_plus', rate: 135 }
        ];
        for (const d of defaults) {
            await RobuxRate.findOneAndUpdate(
                { type: d.type },
                { $setOnInsert: { rate: d.rate } },
                { upsert: true }
            );
        }
    })
    .catch(err => console.error('❌ Gagal koneksi DB:', err));

// Pantau koneksi MongoDB SETELAH tersambung pertama kali — supaya kalau putus di tengah jalan
// (bukan cuma pas start), kita tetap KELIHATAN di log, bukan diam-diam bikin semua command macet.
mongoose.connection.on('disconnected', () => {
    console.error('⚠️ MongoDB terputus! Semua command yang butuh database akan macet sampai konek lagi.');
});
mongoose.connection.on('reconnected', () => {
    console.log('✅ MongoDB tersambung kembali.');
});
mongoose.connection.on('error', (err) => {
    console.error('❌ Error koneksi MongoDB:', err.message);
});

// === PENJAGA DATABASE: sambung ulang otomatis (pengganti restart manual) ===
// Kadang driver terus mencoba server MongoDB yang sedang mati (ECONNREFUSED) & tidak pindah sendiri.
//  - Putus >= 3 menit  -> bot memutus & menyambung ulang dari awal (sama seperti efek restart), dicoba tiap 3 menit.
//  - Putus >= 15 menit -> bot mematikan diri; UptimeRobot (ketuk tiap 5 menit) menyalakannya lagi seperti biasa.
let dbDownSince = null, dbFreshAt = 0, dbFreshBusy = false;
const dbReady = () => mongoose.connection.readyState === 1;
mongoose.connection.on('disconnected', () => { if (!dbDownSince) dbDownSince = Date.now(); });
mongoose.connection.on('connected', () => { dbDownSince = null; });
mongoose.connection.on('reconnected', () => { dbDownSince = null; });
setInterval(async () => {
    if (dbReady()) { dbDownSince = null; return; }
    if (!dbDownSince) dbDownSince = Date.now();
    const down = Date.now() - dbDownSince;
    if (down >= 15 * 60 * 1000) {
        console.error('🔁 [DB] Database putus 15 menit & sambung ulang tidak berhasil -> bot dimatikan, nanti dinyalakan lagi oleh ketukan UptimeRobot.');
        try { FX?.health.markExit('db'); await Promise.race([FX?.health.dbGivingUp(), new Promise(r => setTimeout(r, 5000))]); } catch (e) { /* abaikan */ }
        process.exit(1);
    }
    if (down >= 3 * 60 * 1000 && !dbFreshBusy && Date.now() - dbFreshAt >= 3 * 60 * 1000) {
        dbFreshBusy = true; dbFreshAt = Date.now();
        console.error(`🔁 [DB] Database putus ${Math.round(down / 60000)} menit -> menyambung ulang dari awal...`);
        try { await mongoose.disconnect(); } catch (e) { /* abaikan */ }
        try {
            await mongoose.connect(process.env.MONGODB_URI, MONGO_OPTS);
            console.log('✅ [DB] Database tersambung lagi (sambung ulang otomatis).');
            try { FX?.health.dbRecovered(down); } catch (e) { /* abaikan */ }
        }
        catch (e) { console.error('❌ [DB] Sambung ulang gagal:', e.message); }
        dbFreshBusy = false;
    }
}, 30 * 1000);

// Database sedang putus: jawab LANGSUNG (bukan "thinking" lama). Tiket -> pesan "ditutup sementara".
function dbDownGuard(interaction) {
    if (dbReady() || interaction.isAutocomplete?.()) return false;
    if (interaction.isButton() && interaction.customId.startsWith('lb_')) return false; // Top Spenders tampil dari memori
    const closed = (t) => interaction.reply({ content: ticketPausedReply(t), flags: MessageFlags.Ephemeral }).catch(() => {});
    if (interaction.isButton() && interaction.customId.startsWith('tc_')) { closed(interaction.customId.replace('tc_', '')); return true; }
    if (interaction.isModalSubmit() && interaction.customId.startsWith('tm_')) { closed(interaction.customId.replace('tm_', '')); return true; }
    interaction.reply({ content: '⏳ Bot sedang menyambung ulang ke database. Coba lagi 1–2 menit lagi ya.', flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
}

// =============================================================
// === HELPER: Parse Amount & Format Rupiah ====================
// =============================================================
function parseAmount(input) {
    if (typeof input !== 'string') return NaN;
    const cleaned = input.trim().replace(/\./g, '');
    if (!/^\d+$/.test(cleaned)) return NaN;
    return parseInt(cleaned, 10);
}

function formatRupiah(num) {
    return Number(num || 0).toLocaleString('id-ID');
}

// === FUNGSI GENERATE LIVE MENU EMBED ===
function buildMenuEmbed(menuType, rate) {
    const embed = new EmbedBuilder().setColor(0x4F4580);
    const authorIcon = 'https://cdn.discordapp.com/attachments/1500317839507062897/1515115963928940706/iconbot.png?ex=6a2dd533&is=6a2c83b3&hm=747d02971654e0e51f924d09f1ad3737bef4e1bf19ba157a6dd1c397093b9ce0&';
    embed.setAuthor({ name: 'VibeBlox', iconURL: authorIcon });

    // Definisi Emoji (a = animasi/GIF)
    const rx = '<:robux:1497884445494087752>'; // Static
    const arr = '<:arrow:1515113279494684762>'; // Static
    const ver = '<a:verified:1502074502228738098>'; // Animasi (GIF)
    const gift = '<:purplegift:1515114763842097175>'; // Static
    const ann = '<a:announcement:1515137458126328003>'; // Animasi (GIF)
    
    // Garis pembatas elegan untuk spacing
    const separator = '──────────────────────────────';

if (menuType === 'howtoorder') {
        embed.setTitle(`${ann} CARA PEMESANAN (HOW TO ORDER)`)
             .setDescription(`Selamat datang di VibeBlox! Silakan ikuti panduan di bawah ini untuk melakukan transaksi.\n\n${separator}\n\n**🛒 DAFTAR HARGA (PRICELIST)**\nKlik tombol di bawah untuk melihat harga sesuai metode:\n• **Robux Via Community**: (Instant, tanpa potongan, wajib join 14 hari)\n• **Robux Via Gamepass**: (Sistem After Tax, terima bersih, pending 5 Hari)\n• **Robux Via Login**: (Robux Instant via login untuk top up, 5-15 menit)\n• **Robux Send Username**: (Robux instant via Send Username, tanpa pending)\n• **Gift In-Game**: (Gift item langsung di dalam Map)\n\n${separator}\n\n**📋 LANGKAH-LANGKAH ORDER**\n1. Tentukan jumlah Robux atau Item dari channel harga.\n2. Buka tiket pembelian kamu.\n3. Beri tahu admin apa yang ingin dibeli.\n4. Selesaikan pembayaran dan kirimkan bukti transfer.\n5. Admin akan memproses pesananmu dengan cepat dan aman! ${ver}`)
             .setImage('https://cdn.discordapp.com/attachments/1500317839507062897/1515102392457367562/Frame_61.png?ex=6a2dc88f&is=6a2c770f&hm=1a7cd451fef3f7f7e979de69fc2cb9260d3169bd29e40cfc66d53e4a26f9e33d&');
        return embed;
    }

    const m = [100, 500, 1000, 2000, 5000, 10000];
    let priceList = '';

    if (menuType === 'vilog') {
        const mv = [500, 1000, 1500, 2000, 5000, 10000];
        priceList = `**Rate: Rp ${formatRupiah(rate)} / 500 Robux**\n`;
        mv.forEach(val => priceList += `${val} ${rx} ${arr} Rp ${formatRupiah((val/500)*rate)}\n`);
        priceList += `\n*Note: Minimal pembelian 500 Robux.*`;
        
        embed.setTitle(`${ann} PRICE LIST VIA LOGIN (INSTANT)`)
             .setDescription(`**100% Aman, Clean & Anti-CC** ${ver}\nTop-up Robux langsung masuk tanpa pending. Proses dijamin **100% Legal dan Anti-Phising**. Keamanan privasi kamu adalah prioritas mutlak kami; setelah proses pengisian selesai, **akun akan otomatis di-logout** dari perangkat admin.\n\n${priceList}`)
             .setImage('https://cdn.discordapp.com/attachments/1500317839507062897/1515102338266955947/Frame_59.png?ex=6a2dc882&is=6a2c7702&hm=0b73e82c385053de2830cbfa93379cdc67e87fdd6e650130377f99e5bb4b28df&');

    } else if (menuType === 'community') {
        priceList = `**Rate: Rp ${rate} / 1 Robux**\n`;
        m.forEach(val => priceList += `${val} ${rx} ${arr} Rp ${formatRupiah(val*rate)}\n`);
        
        embed.setTitle(`${ann} PRICE LIST VIA PAYOUT COMMUNITY (INSTANT)`)
             .setDescription(`**Pengiriman Robux Langsung (Tanpa Login/Pending)** ${ver}\nRobux dikirim langsung ke saldo akun melalui sistem Payout Community Roblox kami. **SYARAT WAJIB**: Sesuai kebijakan Roblox, kamu **wajib sudah bergabung (Join) di Community kami minimal 14 Hari** agar sistem mengizinkan proses pencairan dana.\n\n**Ingin link Community-nya?**\nSilakan tanya langsung ke admin di tiket/DM ya! 🙋\n\n**Cara cek status 14 hari kamu?**\nCara cek eligible username Roblox-nya sudah 14 hari di Community atau belum, bisa gunakan fitur \`/cek-eligible\` di channel <#1504349336559947818>.\n\n${priceList}`)
             .setImage('https://cdn.discordapp.com/attachments/1500317839507062897/1515102402657915081/Frame_57.png?ex=6a2dc892&is=6a2c7712&hm=59ff55fdb78d365538f8464c291d309c1be584876ee2ff194d350935245ee954&');

    } else if (menuType === 'gamepass_after') {
        priceList = `**Rate: Rp ${rate} / 1 Robux**\n`;
        m.forEach(val => priceList += `${val} ${rx} ${arr} Rp ${formatRupiah(val*rate)}\n`);
        
        embed.setTitle(`${ann} PRICE LIST VIA GAMEPASS (AFTER TAX)`)
             .setDescription(`**Jaminan Terima Bersih & 100% Legal** ${ver}\nPembelian Robux melalui sistem pembuatan Gamepass. Kami **HANYA menjual sistem After Tax (Terima Bersih)**, artinya nominal di bawah adalah **jumlah mutlak yang pasti masuk** ke saldo kamu (Pajakan 30% sepenuhnya kami yang tanggung). Estimasi Robux cair dari status pending adalah **5 Hari (120 Jam)**.\n\n${priceList}`)
             .setImage('https://cdn.discordapp.com/attachments/1500317839507062897/1515102379018551316/Frame_58.png?ex=6a2dc88c&is=6a2c770c&hm=71eeb3d6c2ce1f64c4e47ab8e6f56bbbc2e2fc4948d6f004788e47befda1914f&');

    } else if (menuType === 'robux_plus') {
        priceList = `**Rate: Rp ${rate} / 1 Robux**\n`;
        m.forEach(val => priceList += `${val} ${rx} ${arr} Rp ${formatRupiah(val*rate)}\n`);
            
        embed.setTitle(`${ann} PRICE LIST VIA SEND USERNAME`)
             .setDescription(`**Instant & Cepat via Roblox Plus** ${ver}\nRobux dikirim secara instant tanpa pending. Kamu hanya perlu memberikan username Roblox kamu, dan kami akan mengirimkan Robux-nya menggunakan fitur Roblox Plus dengan aman.\n\n${priceList}`)
             .setImage('https://cdn.discordapp.com/attachments/1500317839507062897/1515102366720852028/Frame_62.png?ex=6a2dc889&is=6a2c7709&hm=b00a59ff9fd0fdcb73d69a10188c0e37f41841f4ac4d7d7db7820f5a61362925&');

    } else if (menuType === 'gig') {
        priceList = `**Rate: Rp ${rate} / 1 Robux**\n`;
        m.forEach(val => priceList += `${val} Robux ${gift} ${arr} Rp ${formatRupiah(val*rate)}\n`);
        
        embed.setTitle(`${ann} PRICE LIST GIFT IN-GAME (ITEM)`)
             .setDescription(`**Harga Item Termurah Untuk Semua Map & Game Roblox** ${ver}\nPembelian item langsung di dalam server game dengan harga **jauh lebih murah**. Metode ini **berlaku untuk SELURUH map & game di Roblox** yang memiliki fitur "Gift" item. Admin akan join ke server kamu dan membelikan item sesuai nominal pesanan.\n\n${priceList}\n**Custom nominal? Tinggal tanya admin aja!** ✅`)
             .setImage('https://cdn.discordapp.com/attachments/1500317839507062897/1515102352980443347/Frame_60.png?ex=6a2dc886&is=6a2c7706&hm=a23232198e220f01660e3affc176796a2ce61536238978eb3d1c14efbbbd9017&');
    }

    return embed;
}

// =============================================================
// === DEBOUNCE LEADERBOARD UPDATE (HEMAT RAM & API CALLS) =====
// =============================================================
let leaderboardTimeout = null;
// Banyak invoice Done beruntun -> DIGABUNG jadi 1x update (tunggu 2 dtk sepi), tapi paling lama 15 dtk
// (supaya Done yang terus-menerus tidak membuat Top Spenders tidak pernah ter-update).
let leaderboardFirstAt = 0;
function scheduleLiveLeaderboardUpdate() {
    lbInvalidateCache(); // data berubah (transaksi / anonymous) -> semua halaman disiapkan ulang di belakang layar
    if (!leaderboardFirstAt) leaderboardFirstAt = Date.now();
    if (leaderboardTimeout) clearTimeout(leaderboardTimeout);
    const wait = Math.max(0, Math.min(2000, leaderboardFirstAt + 15000 - Date.now()));
    leaderboardTimeout = setTimeout(() => {
        leaderboardTimeout = null;
        leaderboardFirstAt = 0;
        updateLiveLeaderboard();
    }, wait);
}

// =============================================================
// === DAFTAR SLASH COMMANDS ===================================
// =============================================================
const slashCommands = [
    { name: 'setupboard', description: 'Setup panel Leaderboard' },
    { name: 'panelstock', description: '[Vibe Owner] Setup panel tracking stock & invoice Community secara real-time' },
    {
        name: 'restock', description: 'Countdown restock Robux (real-time, otomatis 5 hari dari tanggal masuk)',
        options: [
            { name: 'amount', description: 'Jumlah Robux (contoh: 55.000)', type: 3, required: true },
            { name: 'tanggal_masuk', description: 'Tanggal & jam Robux MASUK, format: DD-MM-YYYY HH:MM (contoh: 02-08-2026 17:00)', type: 3, required: true },
            { name: 'community', description: 'Nomor community, pisah koma jika lebih dari satu (contoh: 1,3)', type: 3, required: true }
        ]
    },
    {
        name: 'adduangmasuk', description: 'Tambah saldo spent pembeli',
        options: [
            { name: 'user', description: 'Pilih User', type: 6, required: true },
            { name: 'amount', description: 'Nominal Rupiah (contoh: 50.000)', type: 3, required: true },
            { 
                name: 'sumber', description: 'Pilih sumber uang masuk', type: 3, required: true,
                choices: [
                    { name: 'Store Utama', value: 'utama' },
                    { name: 'Partner', value: 'partner' }
                ]
            },
            { name: 'keterangan', description: 'Keterangan/Kategori', type: 3, required: false }
        ]
    },
    {
        name: 'minuangmasuk', description: 'Kurangi saldo spent pembeli',
        options: [
            { name: 'user', description: 'Pilih User', type: 6, required: true },
            { name: 'amount', description: 'Nominal Rupiah (contoh: 50.000)', type: 3, required: true },
            { 
                name: 'sumber', description: 'Pilih sumber yang akan dikurangi', type: 3, required: true,
                choices: [
                    { name: 'Store Utama', value: 'utama' },
                    { name: 'Partner', value: 'partner' }
                ]
            },
            { name: 'keterangan', description: 'Keterangan/Kategori', type: 3, required: false }
        ]
    },
    {
        name: 'adduangkeluar', description: 'Catat pengeluaran toko',
        options: [
            { name: 'amount', description: 'Nominal Rupiah (contoh: 150.000)', type: 3, required: true },
            { name: 'keterangan', description: 'Keterangan Pengeluaran', type: 3, required: false }
        ]
    },
    {
        name: 'minuangkeluar', description: 'Revisi/kurangi pengeluaran toko',
        options: [
            { name: 'amount', description: 'Nominal Rupiah (contoh: 150.000)', type: 3, required: true },
            { name: 'keterangan', description: 'Keterangan Revisi', type: 3, required: false }
        ]
    },
    { name: 'summary', description: 'Lihat laporan keuangan (Profit/Minus)' },
    {
        name: 'anonymous', description: 'Sembunyikan nama user dari Leaderboard',
        options: [{ name: 'user', description: 'Pilih User', type: 6, required: true }]
    },
    {
        name: 'unanonymous', description: 'Tampilkan kembali nama user di Leaderboard',
        options: [{ name: 'user', description: 'Pilih User', type: 6, required: true }]
    },
    { name: 'qris', description: 'Tampilkan QRIS pembayaran VibeBlox' },
    { name: 'bca', description: 'Tampilkan info rekening BCA VibeBlox' },
    { name: 'dana', description: 'Tampilkan info pembayaran Dana VibeBlox' },
    { name: 'gopay', description: 'Tampilkan info pembayaran GoPay VibeBlox' },
    { name: 'vouch', description: 'Template vouch (hanya terlihat olehmu)' },
    { name: 'linkcommunity', description: 'Tampilkan link grup komunitas Roblox' },
    {
        name: 'editform',
        description: '[Owner/Handler/Partner] Edit Username Roblox dan/atau Jumlah Robux pada form tiket ini',
        options: [
            { name: 'username', description: 'Username Roblox baru (kosongkan jika tidak diubah)', type: 3, required: false },
            { name: 'robux', description: 'Jumlah Robux baru (kosongkan jika tidak diubah)', type: 4, required: false }
        ]
    },
    // --- TAMBAHAN BARU: PRE-ORDER ---
    {
        name: 'pre-order',
        description: '[Owner/Handler] Tandai channel ticket ini sebagai Pre-Order (tambah -po di nama channel)'
    },
    {
        name: 'robux', description: 'Kalkulator harga Robux',
        options: [
            {
                name: 'type', description: 'Pilih tipe pembelian', type: 3, required: true,
                choices: [
                    { name: 'Community', value: 'community' },
                    { name: 'Gamepass After', value: 'gamepass_after' },
                    { name: 'Gamepass Before', value: 'gamepass_before' },
                    { name: 'GIG', value: 'gig' },
                    { name: 'Vilog', value: 'vilog' },
                    { name: 'Robux Plus', value: 'robux_plus' }
                ]
            },
            { name: 'amount', description: 'Jumlah Robux yang ingin dibeli', type: 4, required: true }
        ]
    },
    {
        name: 'hargarobux', description: 'Ubah rate harga Robux per type',
        options: [
            {
                name: 'type', description: 'Pilih tipe yang ingin diubah', type: 3, required: true,
                choices: [
                    { name: 'Community', value: 'community' },
                    { name: 'Gamepass After', value: 'gamepass_after' },
                    { name: 'Gamepass Before', value: 'gamepass_before' },
                    { name: 'GIG', value: 'gig' },
                    { name: 'Vilog', value: 'vilog' },
                    { name: 'Robux Plus', value: 'robux_plus' }
                ]
            },
            { name: 'rate', description: 'Rate baru (per 1 Robux / per 500 Robux untuk Vilog)', type: 4, required: true }
        ]
    },
    {
        name: 'invoice', description: 'Buat invoice pembelian Robux',
        options: [
            { name: 'user', description: 'Pilih pembeli', type: 6, required: true },
            {
                name: 'type', description: 'Tipe pembelian', type: 3, required: true,
                choices: [
                    { name: 'Community', value: 'community' },
                    { name: 'Gamepass After', value: 'gamepass_after' },
                    { name: 'Gamepass Before', value: 'gamepass_before' },
                    { name: 'GIG', value: 'gig' },
                    { name: 'Vilog', value: 'vilog' },
                    { name: 'Robux Plus', value: 'robux_plus' }
                ]
            },
            { name: 'amount', description: 'Jumlah Robux', type: 4, required: true }
        ]
    },
    // --- COMMAND PARTNER BARU ---
    {
        name: 'partnerinvoice', description: 'Buat invoice pembelian Robux khusus Partner',
        options: [
            { name: 'user', description: 'Pilih pembeli', type: 6, required: true },
            {
                name: 'type', description: 'Tipe pembelian', type: 3, required: true,
                choices: [
                    { name: 'Community', value: 'community' },
                    { name: 'Gamepass After', value: 'gamepass_after' },
                    { name: 'Gamepass Before', value: 'gamepass_before' },
                    { name: 'GIG', value: 'gig' },
                    { name: 'Vilog', value: 'vilog' },
                    { name: 'Robux Plus', value: 'robux_plus' }
                ]
            },
            { name: 'amount', description: 'Jumlah Robux', type: 4, required: true }
        ]
    },
    { name: 'partnersummary', description: 'Lihat laporan keuangan khusus Partner' },
    // ... command invoice sebelumnya ...
    {
        name: 'postmenu', description: 'Posting Live Menu Pricelist',
        options: [
            {
                name: 'type', description: 'Pilih tipe menu yang mau dipost', type: 3, required: true,
                choices: [
                    { name: 'Community Payout', value: 'community' },
                    { name: 'Gamepass', value: 'gamepass_after' },
                    { name: 'Via Login (Vilog)', value: 'vilog' },
                    { name: 'Send Username', value: 'robux_plus' },
                    { name: 'Gift In Game', value: 'gig' },
                    { name: 'How To Order', value: 'howtoorder' }
                ]
            }
        ]
    },

    // --- TAMBAHAN TICKET SYSTEM ---
    {
        name: 'ticket',
        description: 'Post panel Embed Ticket System VibeBlox'
    },
    {
        name: 'buttonticket',
        description: 'Enable/Disable tombol tiket · Community: Normal / Ketat (War) / Pre-Order / Disable',
        options: [
            {
                name: 'tipe', description: 'Pilih tipe via', type: 3, required: true,
                choices: [
                    { name: 'Community', value: 'community' },
                    { name: 'Send Plus', value: 'robux_plus' },
                    { name: 'Support Ticket', value: 'support' },
                    { name: 'Gamepass', value: 'gamepass' },
                    { name: 'Gift In-Game', value: 'gig' },
                    { name: 'Limited Item', value: 'limited' },
                    { name: 'Middleman', value: 'mm' }
                ]
            },
            {
                name: 'status', description: 'Enable/Disable · khusus Community: Normal, Ketat (War), Pre-Order', type: 3, required: true,
                choices: [
                    { name: 'Enable', value: 'enable' },
                    { name: 'Disable', value: 'disable' },
                    { name: 'Community: Normal', value: 'normal' },
                    { name: 'Community: Ketat (War) — tolak username belum eligible', value: 'ketat' },
                    { name: 'Community: Pre-Order', value: 'preorder' }
                ]
            }
        ]
    },
    
    //cek eligble
    {
        name: 'cek-eligible', 
        description: 'Cek status 14 hari di grup BEJIRLAH, Vandamoy, Maycomn, VibeBlox & LemonY Studio',
        options: [
            { name: 'username', description: 'Username Roblox pembeli', type: 3, required: true }
        ]
    },
    // --- TAMBAHAN BARU: CEK TRANSAKSI (OWNER/HANDLER ONLY) ---
    {
        name: 'cek-transaksi',
        description: 'Cek total Robux payout ke username tertentu (5/10/30 hari)',
        options: [
            { name: 'username', description: 'Username Roblox penerima payout', type: 3, required: true }
        ]
    },
    // --- TAMBAHAN BARU: OMEN ---
    { 
        name: 'omen', description: 'Tampilkan metode pembayaran Partner Omen' 
    },
    // --- TAMBAHAN BARU: FORM TICKET ---
    {
        name: 'form',
        description: 'Kirim template form untuk pembeli di ticket'
    }
];

client.once('ready', async () => {
    console.log(`✅ Bot ${client.user.tag} Online!`);

    try {
        // Memuat SELURUH channel di server ke dalam cache saat bot online
        // Ini menggantikan fetchChildren yang error, dan jauh lebih aman.
        for (const guild of client.guilds.cache.values()) {
            await guild.channels.fetch().catch(() => {});
        }
        console.log('✅ Seluruh data Channel berhasil dimuat ke Cache!');
    } catch (e) {
        console.error('❌ Gagal memuat Cache Channel:', e);
    }

    // --- FIX PERCOBAAN: samakan izin akses di LEVEL KATEGORI 2 & 3 dengan kategori 1 ---
    // Kategori 1 "Private" OFF, kategori 2 & 3 "Private" ON — bedanya, role staff cuma dikasih akses
    // per-CHANNEL tiket (bukan di kategori-nya sendiri) untuk kategori 2 & 3. Ini nyamain biar konsisten,
    // dengan harapan (BUKAN jaminan) bisa bantu soal collapse di client admin.
    try {
        const categoriesToFix = TICKET_CATEGORY_IDS.slice(1); // Ticket 2, 3, 4 & 5
        const staffRoles = TICKET_STAFF_ROLES; // Owner, Handler, Partner

        for (const guild of client.guilds.cache.values()) {
            for (const catId of categoriesToFix) {
                const cat = guild.channels.cache.get(catId);
                if (!cat) continue;
                for (const roleId of staffRoles) {
                    await cat.permissionOverwrites.edit(roleId, {
                        ViewChannel: true,
                        SendMessages: true,
                        ReadMessageHistory: true
                    }).catch(err => console.error(`Gagal set izin kategori ${catId} untuk role ${roleId}:`, err.message));
                }
            }
        }
        console.log('✅ Sinkronisasi izin kategori 2 - 5 selesai.');
    } catch (e) {
        console.error('❌ Gagal sinkronisasi izin kategori:', e.message);
    }

    // --- AUTO GESER ANTRIAN TIKET: rapikan sekali saat bot online
    // (jaga-jaga ada tiket yang di-close waktu bot sedang mati) ---
    for (const guild of client.guilds.cache.values()) {
        scheduleTicketRebalance(guild, 3000);
    }
    
       try {
        await client.application.commands.set([...slashCommands, ...(FX?.commands || [])]);
        console.log('✅ Slash Commands berhasil didaftarkan!');
    } catch (err) {
        console.error('❌ Gagal mendaftarkan Slash Commands:', err);
    }

    // --- RESTOCK: mulai loop countdown real-time (jalan tiap 15 detik) ---
    // Karena berbasis timestamp absolut di DB, ini otomatis "nyambung" lagi walau bot sempat mati/restart.
    tickRestocks(); // jalankan sekali langsung saat startup, jangan nunggu 15 detik pertama
    setInterval(tickRestocks, 15000);

    // --- PANEL STOCK: refresh berkala (jaga-jaga kalau saldo Group Funds berubah dari luar bot,
    // dan sebagai self-heal kalau ada event yang sempat terlewat pas bot offline) ---
    refreshPanelFunds(); // ambil saldo sekali saat bot online (panel ikut terupdate setelahnya)
    setInterval(refreshPanelFunds, 30000);
    // --- PANEL STOCK: scan PENDING ROBUX tiap community (lebih jarang, tiap 5 menit) ---
    refreshPendingCache();
    setInterval(refreshPendingCache, PENDING_REFRESH_MS);
});



// === FUNGSI AUTO ROLE PEMBELI ===
async function updateSpenderRoles(member, userData) {
    if (!member || !userData) return;

    // Daftar ID Role
    const roleClient = '1489610714988417145';
    const roleElite = '1489611849245786347';
    const rolePrime = '1490140596298580048';
    const roleBeast = '1523587564504875058';       // 10 Juta+
    const roleSovereign = '1523588030630203502';   // 25 Juta+
    const roleImmortal = '1523588314303697006';    // 50 Juta+

    const spentUang = userData.uangMasuk;
    const isAnon = userData.isAnonymous;

    try {
        // 1. Role Client (> 0)
        if (spentUang > 0 && !member.roles.cache.has(roleClient)) {
            await member.roles.add(roleClient);
        } else if (spentUang <= 0 && member.roles.cache.has(roleClient)) {
            await member.roles.remove(roleClient);
        }

        // 2. Role Elite (>= 1 Juta)
        if (spentUang >= 1000000 && !isAnon && !member.roles.cache.has(roleElite)) {
            await member.roles.add(roleElite);
        } else if ((spentUang < 1000000 || isAnon) && member.roles.cache.has(roleElite)) {
            await member.roles.remove(roleElite);
        }

        // 3. Role Prime (>= 5 Juta)
        if (spentUang >= 5000000 && !isAnon && !member.roles.cache.has(rolePrime)) {
            await member.roles.add(rolePrime);
        } else if ((spentUang < 5000000 || isAnon) && member.roles.cache.has(rolePrime)) {
            await member.roles.remove(rolePrime);
        }

        // 4. Role Vibe Beast (>= 10 Juta)
        if (spentUang >= 10000000 && !isAnon && !member.roles.cache.has(roleBeast)) {
            await member.roles.add(roleBeast);
        } else if ((spentUang < 10000000 || isAnon) && member.roles.cache.has(roleBeast)) {
            await member.roles.remove(roleBeast);
        }

        // 5. Role Vibe Sovereign (>= 25 Juta)
        if (spentUang >= 25000000 && !isAnon && !member.roles.cache.has(roleSovereign)) {
            await member.roles.add(roleSovereign);
        } else if ((spentUang < 25000000 || isAnon) && member.roles.cache.has(roleSovereign)) {
            await member.roles.remove(roleSovereign);
        }

        // 6. Role Vibe Immortal (>= 50 Juta)
        if (spentUang >= 50000000 && !isAnon && !member.roles.cache.has(roleImmortal)) {
            await member.roles.add(roleImmortal);
        } else if ((spentUang < 50000000 || isAnon) && member.roles.cache.has(roleImmortal)) {
            await member.roles.remove(roleImmortal);
        }
    } catch (err) {
        console.error("Gagal update role:", err.message);
    }
}
// =============================================================
// === FUNGSI GENERATE LEADERBOARD =============================
// =============================================================
// --- CACHE LEADERBOARD (bikin tombol Next/Prev cepat) ---
// Penyebab lambat sebelumnya: cache user Discord dibatasi 50 (hemat RAM), jadi nama pembeli di halaman 2+
// diambil dari API Discord SATU PER SATU (10 request berurutan per halaman).
// Sekarang: nama disimpan sendiri (6 jam) & diambil BERSAMAAN, query database berjalan BERSAMAAN,
// dan halaman yang sudah dibuat disimpan 2 menit (otomatis dibuang begitu ada transaksi / anonymous baru).
const LB_NAME_TTL_MS = 6 * 60 * 60 * 1000;
const LB_PAGE_TTL_MS = 10 * 60 * 1000; // halaman disegarkan di belakang layar (data berubah -> langsung disiapkan ulang)
const lbNameCache = new Map();   // userId -> { name, at }
const lbPageCache = new Map();   // page -> { data, at, version }
let lbCacheVersion = 0;
let lbSnap = null;               // { version, at, users(top 100), totalPages, totalAmountServer }
let lbSnapLoading = null;        // single-flight: 1 pengambilan data untuk semua halaman sekaligus
let lbWarming = null;
let lbWarmTimer = null;

// Data berubah (transaksi / anonymous): tandai versi lama. Halaman lama TETAP boleh ditampilkan ke tombol Prev/Next
// sebentar (beberapa detik) sementara semua halaman disiapkan ulang di belakang layar -> klik tidak pernah menunggu.
// Pesan leaderboard utama (halaman 1) tetap selalu memakai data terbaru.
let lbWarmFirstAt = 0;
function lbInvalidateCache() {
    lbCacheVersion++;
    if (!lbWarmFirstAt) lbWarmFirstAt = Date.now();
    if (lbWarmTimer) clearTimeout(lbWarmTimer);
    const wait = Math.max(0, Math.min(2500, lbWarmFirstAt + 15000 - Date.now())); // digabung, paling lama 15 dtk
    lbWarmTimer = setTimeout(() => { lbWarmTimer = null; lbWarmFirstAt = 0; lbWarmAll().catch(() => {}); }, wait);
}

function lbClampPage(page) {
    page = parseInt(page, 10) || 1;
    return Math.min(Math.max(page, 1), 10);
}

// allowStale: untuk tombol Prev/Next — tampilkan halaman tersimpan (walau versi lama) & segarkan di belakang layar
function lbGetCachedPage(page, allowStale = false) {
    const c = lbPageCache.get(lbClampPage(page));
    if (!c) return null;
    const fresh = c.version === lbCacheVersion && Date.now() - c.at < LB_PAGE_TTL_MS;
    if (fresh) return c.data;
    if (!allowStale || Date.now() - c.at > 6 * 60 * 60 * 1000) return null;
    lbWarmAll().catch(() => {}); // sudah lama / data berubah -> siapkan ulang di belakang layar
    return c.data;
}

// Nama Top Spenders disimpan ke file -> setelah bot restart nama langsung ada (tidak perlu tanya Discord satu per satu)
const LB_NAMES_FILE = require('path').join(__dirname, '.lb-names.json');
try {
    const savedNames = JSON.parse(require('fs').readFileSync(LB_NAMES_FILE, 'utf8'));
    for (const [id, v] of Object.entries(savedNames)) if (v?.name) lbNameCache.set(id, v);
} catch (e) { /* belum ada file */ }
let lbNamesSaveTimer = null;
function lbSaveNames() {
    if (lbNamesSaveTimer) return;
    lbNamesSaveTimer = setTimeout(() => {
        lbNamesSaveTimer = null;
        try { require('fs').writeFileSync(LB_NAMES_FILE, JSON.stringify(Object.fromEntries(lbNameCache))); } catch (e) { /* abaikan */ }
    }, 5000);
}
// Ambil nama yang BELUM diketahui sekaligus dalam 1 permintaan (lewat koneksi gateway), bukan 1 permintaan per orang.
// (Permintaan per orang diantre Discord satu per satu -> dulu bisa puluhan detik setelah bot restart.)
async function lbPrefetchNames(ids) {
    const need = ids.filter(id => {
        const s = lbNameCache.get(id);
        return !(s && Date.now() - s.at < LB_NAME_TTL_MS) && !client.users.cache.has(id);
    });
    if (!need.length) return;
    for (const guild of client.guilds.cache.values()) {
        try {
            const members = await guild.members.fetch({ user: need.slice(0, 100), time: 8000 });
            members.forEach(m => lbNameCache.set(m.id, { name: m.user.username, at: Date.now() }));
            if (members.size) lbSaveNames();
        } catch (e) { /* sisanya diambil satu per satu seperti biasa */ }
    }
}

async function lbResolveName(userId) {
    const saved = lbNameCache.get(userId);
    if (saved && Date.now() - saved.at < LB_NAME_TTL_MS) return saved.name;
    let name;
    const cachedUser = client.users.cache.get(userId);
    if (cachedUser) {
        name = cachedUser.username;
    } else {
        try {
            name = (await client.users.fetch(userId, { cache: false })).username;
        } catch (err) {
            if (err?.code !== 10013) return saved ? saved.name : 'Unknown'; // gangguan sementara: jangan disimpan
            name = 'Akun_Dihapus';                                           // 10013 = akun benar-benar sudah tidak ada
        }
    }
    if (lbNameCache.size > 500) lbNameCache.clear(); // batas RAM (normalnya cuma ±100 nama: 10 halaman x 10)
    lbNameCache.set(userId, { name, at: Date.now() });
    lbSaveNames();
    return name;
}

// Ambil data SEMUA halaman (top 100) sekaligus: 4 query database, sekali saja walau banyak yang klik bersamaan
async function lbLoadSnapshot() {
    if (lbSnap && lbSnap.version === lbCacheVersion && Date.now() - lbSnap.at < LB_PAGE_TTL_MS) return lbSnap;
    if (lbSnapLoading) return lbSnapLoading;
    const version = lbCacheVersion;
    lbSnapLoading = (async () => {
        const limit = 10;
        // 4 query database dijalankan BERSAMAAN (bukan satu per satu). .lean() = hemat RAM
        const [users, totalUsers, storeData, partnerData] = await Promise.all([
            User.find({ uangMasuk: { $gt: 0 } }).sort({ uangMasuk: -1 }).limit(limit * 10).select('userId uangMasuk isAnonymous').lean(),
            User.countDocuments({ uangMasuk: { $gt: 0 } }),
            Store.findOne({ storeId: 'VIBEBLOX_FINANCE' }).select('totalUangMasuk').lean(),
            Partner.find({}).select('totalUangMasuk').lean()
        ]);
        // nama 100 pembeli: yang belum diketahui diambil sekaligus (maks 8 dtk; sisanya cara lama)
        const ids = users.filter(u => !u.isAnonymous).map(u => u.userId);
        await Promise.race([lbPrefetchNames(ids), new Promise(r => setTimeout(r, 8000))]).catch(() => {});
        const calculatedPages = Math.ceil(totalUsers / limit) || 1;
        // MENGHITUNG TOTAL SERVER (UTAMA + PARTNER)
        const storeTotal = storeData ? (storeData.totalUangMasuk || 0) : 0;
        const partnerTotal = partnerData.reduce((acc, curr) => acc + (curr.totalUangMasuk || 0), 0);
        const snap = { version, at: Date.now(), users, totalPages: Math.min(calculatedPages, 10), totalAmountServer: storeTotal + partnerTotal };
        if (version === lbCacheVersion) lbSnap = snap;
        return snap;
    })().finally(() => { lbSnapLoading = null; });
    return lbSnapLoading;
}

async function lbRenderPage(page, snap) {
    const limit = 10;
    const skip = (page - 1) * limit;
    const users = snap.users.slice(skip, skip + limit);
    const totalPages = snap.totalPages;
    const totalAmountServer = snap.totalAmountServer;

    // Nama semua user di halaman ini diambil BERSAMAAN
    const names = await Promise.all(users.map(u => (u.isAnonymous ? 'Anonymous' : lbResolveName(u.userId))));

    let listText = '';
    for (let i = 0; i < users.length; i++) {
        const user = users[i];
        const rank = skip + i + 1;
        let rankMedal;

        if (rank === 1) rankMedal = '🥇';
        else if (rank === 2) rankMedal = '🥈';
        else if (rank === 3) rankMedal = '🥉';
        else rankMedal = `\`#${rank}\``;

        let namaUser = names[i] || 'Unknown';
        if (!user.isAnonymous && namaUser.length > 12) namaUser = namaUser.substring(0, 12) + '..';

        listText += `${rankMedal} **@${namaUser}** — 💸 Rp ${formatRupiah(user.uangMasuk)}\n`;
    }

    if (listText === '') listText = '_Belum ada data transaksi pembeli._';

    const embed = new EmbedBuilder()
        .setColor(0x4F4580)
        .setTitle('🏆 Top Spenders Vibeblox')
        .setDescription(listText)
        .addFields(
            { name: '💰 Total Amount Server', value: `**Rp ${formatRupiah(totalAmountServer)}**`, inline: false }
        )
        .setFooter({ text: `Halaman ${page}/${totalPages} • Tingkatkan transaksimu untuk naik pangkat!` })
        .setTimestamp();

    const row = new ActionRowBuilder()
        .addComponents(
            new ButtonBuilder()
                .setCustomId(`lb_prev_${page}`)
                .setLabel('◀ Prev')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(page <= 1),
            new ButtonBuilder()
                .setCustomId(`lb_next_${page}`)
                .setLabel('Next ▶')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(page >= totalPages)
        );

    const data = { embeds: [embed.toJSON()], components: [row.toJSON()] };
    Object.defineProperty(data, 'totalPages', { value: totalPages, enumerable: false }); // info internal, tidak ikut dikirim ke Discord
    // Simpan hanya kalau data tidak berubah selama halaman ini dibuat (cegah data lama menimpa yang baru)
    if (snap.version === lbCacheVersion) lbPageCache.set(page, { data, at: Date.now(), version: snap.version });
    return data;
}

async function generateLeaderboard(page) {
    page = lbClampPage(page);
    const cached = lbGetCachedPage(page);
    if (cached) return cached;
    const snap = await lbLoadSnapshot();
    return lbRenderPage(page, snap);
}

// Siapkan SEMUA halaman (1-10) di belakang layar -> tombol Prev/Next langsung tampil dari memori
async function lbWarmAll() {
    if (lbWarming) return lbWarming;
    lbWarming = (async () => {
        const snap = await lbLoadSnapshot();
        for (let p = 1; p <= snap.totalPages; p++) {
            if (snap.version !== lbCacheVersion) break; // data berubah lagi -> putaran berikutnya yang menyiapkan
            const c = lbPageCache.get(p);
            if (c && c.version === snap.version && Date.now() - c.at < LB_PAGE_TTL_MS) continue;
            await lbRenderPage(p, snap);
        }
    })().catch(e => console.error('[LEADERBOARD] Gagal menyiapkan halaman:', e.message)).finally(() => { lbWarming = null; });
    return lbWarming;
}
async function updateLiveLeaderboard() {
    try {
        const storeData = await Store.findOne({ storeId: 'VIBEBLOX_FINANCE' }).lean();
        if (!storeData || !storeData.leaderboardMessageId || !storeData.leaderboardChannelId) return;

        const channel = await client.channels.fetch(storeData.leaderboardChannelId);
        if (!channel) return;

        const message = await channel.messages.fetch(storeData.leaderboardMessageId);
        if (!message) return;

        const boardData = await generateLeaderboard(1);
        await message.edit(boardData);
    } catch (err) {
        console.error("Leaderboard gagal update:", err.message);
    }
}

// =====================================================================
// === VOUCH TRACKING: UPDATE TAMPILAN FORM TIKET (dengan percobaan ulang) ===
// =====================================================================
// Database = sumber kebenaran. Tampilan form tiket disesuaikan ke database; kalau gagal
// (Discord gangguan sesaat), ditandai embedSynced=false lalu diulang otomatis tiap 2 menit.
async function syncVouchEmbed(tv, channel = null) {
    try {
        let gone = false;
        const ch = channel || await client.channels.fetch(tv.channelId).catch(err => { if (err?.code === 10003) gone = true; return null; });
        if (!ch && !gone) return false; // gangguan sementara -> coba lagi nanti
        const formMsg = ch ? await ch.messages.fetch(tv.messageId).catch(err => { if (err?.code === 10008) gone = true; return null; }) : null;
        if (gone) { await TicketVouch.deleteOne({ _id: tv._id }); return false; } // tiket/form benar-benar sudah dihapus
        if (!formMsg) return false;

        // Cek ulang database tepat sebelum edit (bisa saja status baru di-reset oleh invoice baru di tiket ini)
        const fresh = await TicketVouch.findById(tv._id);
        if (!fresh || !fresh.vouched) return false;

        const oldFormEmbed = formMsg.embeds[0];
        if (oldFormEmbed) {
            const updatedFields = oldFormEmbed.fields.map(f =>
                f.name === '🗣️ Status Vouch'
                    ? { name: f.name, value: '✅ Sudah melakukan Vouch', inline: f.inline }
                    : f
            );
            const newFormEmbed = EmbedBuilder.from(oldFormEmbed).setFields(updatedFields);
            await discordRetry(() => formMsg.edit({ embeds: [newFormEmbed] }));
        }
        await TicketVouch.updateOne({ _id: tv._id, vouched: true }, { $set: { embedSynced: true } });
        return true;
    } catch (e) {
        console.error(`Gagal update tampilan vouch di ticket ${tv.channelId}:`, e.message);
        return false;
    }
}

// Perbaikan otomatis: tampilan form yang sempat gagal diupdate, diulang tiap 2 menit
setInterval(async () => {
    if (!client.isReady()) return;
    try {
        const unsynced = await TicketVouch.find({ vouched: true, embedSynced: false }).limit(20);
        for (const tv of unsynced) await syncVouchEmbed(tv);
    } catch (e) {}
}, 2 * 60 * 1000);

// === EVENT: BACA CHAT TEXT BIASA (KHUSUS VOUCH) ===
const VOUCH_CHANNEL_ID = '1488903383963406507';
const vouchMsgInProcess = new Set(); // cegah 1 pesan diproses 2x bersamaan (live + pemindaian ulang)

// Proses 1 pesan vouch: dihitung SAH untuk 1 tiket milik pembeli yang sama, yang masih pending
// DAN invoice-nya di-done SEBELUM pesan ini dikirim (doneAt <= waktu pesan).
// Vouch lama (sebelum invoice terkait selesai) otomatis tidak ikut dihitung.
async function processVouchMessage(message) {
    if (!message || message.author?.bot) return;
    if (vouchMsgInProcess.has(message.id)) return;
    vouchMsgInProcess.add(message.id);
    try {
        // Pesan ini sudah pernah dipakai untuk mencentang tiket -> jangan dihitung lagi
        if (await TicketVouch.exists({ vouchMessageId: message.id })) return;

        const pendingTickets = await TicketVouch.find({
            buyerId: message.author.id,
            vouched: false,
            doneAt: { $lte: message.createdAt }
        }).sort({ doneAt: 1 }); // tiket yang invoicenya paling dulu selesai didahulukan

        for (const tv of pendingTickets) {
            // 1. Pastikan tiket & form-nya masih ada. Data dihapus HANYA kalau Discord memastikan
            //    sudah tidak ada (10003/10008), BUKAN karena gangguan koneksi sesaat.
            let gone = false;
            const ch = await client.channels.fetch(tv.channelId).catch(err => { if (err?.code === 10003) gone = true; return null; });
            if (!gone && ch) {
                await ch.messages.fetch(tv.messageId).catch(err => { if (err?.code === 10008) gone = true; });
            }
            if (gone) { await TicketVouch.deleteOne({ _id: tv._id }).catch(() => {}); continue; }

            // 2. Kunci vouch ke tiket ini di DATABASE dulu (sumber kebenaran).
            //    Kalau database gagal -> berhenti, jangan dialihkan ke tiket lain.
            try {
                tv.vouched = true;
                tv.embedSynced = false;
                tv.vouchMessageId = message.id;
                await tv.save();
            } catch (e) {
                console.error(`Gagal simpan vouch ticket ${tv.channelId}:`, e.message);
                break;
            }

            // 3. Update tampilan form (dengan percobaan ulang). Kalau tetap gagal,
            //    diulang otomatis tiap 2 menit — vouch TIDAK pindah ke tiket lain.
            await syncVouchEmbed(tv, ch);
            if (FX) FX.onVouch();
            evaluateAutoClose(tv.channelId, true).catch(() => {}); // AUTO-CLOSE: cek apakah tiket siap ditutup
            break; // 1 pesan vouch hanya untuk 1 tiket
        }
    } catch (e) {
        console.error('Gagal proses vouch tracking:', e.message);
    } finally {
        vouchMsgInProcess.delete(message.id);
    }
}

client.on('messageCreate', async (message) => {
    if (message.author.bot) return;
    handleAutoCloseActivity(message); // AUTO-CLOSE: pantau aktivitas di tiket yang sedang hitung mundur
    if (FX) FX.onTicketMessage(message); // ANTREAN "SUDAH BAYAR": bukti bayar di tiket yang punya invoice
    if (message.channel.id !== VOUCH_CHANNEL_ID) return;

    try {
        await message.react('1502074502228738098');
    } catch (err) {}

    await processVouchMessage(message);
});

// --- PEMINDAIAN ULANG: vouch yang dikirim saat bot mati/restart tetap terhitung ---
// Saat bot online, baca ulang pesan di channel vouch sejak invoice pending paling lama di-done
// (maks 500 pesan terakhir). Pesan yang sudah pernah dipakai otomatis dilewati.
async function catchUpMissedVouches() {
    try {
        const oldestPending = await TicketVouch.findOne({ vouched: false }).sort({ doneAt: 1 });
        if (!oldestPending) return;

        const channel = await client.channels.fetch(VOUCH_CHANNEL_ID).catch(() => null);
        if (!channel) return;

        const collected = [];
        let before;
        for (let page = 0; page < 5; page++) {
            const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
            if (batch.size === 0) break;
            let reachedOld = false;
            for (const msg of batch.values()) {
                if (msg.createdAt < oldestPending.doneAt) { reachedOld = true; continue; }
                if (!msg.author.bot) collected.push(msg);
            }
            if (reachedOld || batch.size < 100) break;
            before = batch.last().id;
            await sleep(1000);
        }

        // Proses dari yang paling lama, supaya urutan vouch tetap benar
        collected.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
        for (const msg of collected) await processVouchMessage(msg);
        if (collected.length) console.log(`✅ Pemindaian ulang vouch: ${collected.length} pesan dicek.`);
    } catch (e) {
        console.error('Gagal pemindaian ulang vouch:', e.message);
    }
}
client.once('ready', () => setTimeout(catchUpMissedVouches, 15000)); // tunggu cache channel siap
client.once('ready', () => setTimeout(() => lbWarmAll().catch(() => {}), 20000)); // Top Spenders: semua halaman siap di memori

// =====================================================================
// === AUTO-CLOSE TICKET (validasi berlapis) + TRANSCRIPT LENGKAP ===
// =====================================================================
// ALUR:
//  1. Syarat aktif   : invoice terakhir sudah DONE (dibaca dari database, BUKAN dari nama channel -done)
//                      + pembeli sudah VOUCH untuk invoice tsb + TIDAK ada invoice yang masih berjalan
//                      + tidak ada invoice baru setelah transaksi yang di-vouch + bukan tiket Pre-Order.
//  2. Pengumuman     : bot tag pembeli, tiket tutup otomatis 30 menit lagi (tombol "Jangan Tutup").
//  3. Hitung mundur  : - pesan biasa (siapa pun)                 -> diulang 30 menit dari pesan terakhir
//                      - pelanggan bertanya (?) / kirim lampiran /
//                        bahas bayar / order lagi / komplain      -> DITUNDA sampai staf membalas
//                      - "Jangan Tutup" / tombol                  -> DIBATALKAN untuk transaksi ini
//                      - invoice baru / Done baru / Pre-Order     -> dibatalkan, siklus diulang dari awal
//                        (Done -> vouch -> auto-close lagi)
//  4. Sebelum tutup  : SEMUA syarat dicek ULANG langsung dari Discord & database (termasuk pesan yang
//                      terlewat saat bot mati / Discord gangguan).
//  5. Transcript     : isi invoice (embed) + semua lampiran (bukti bayar dll) WAJIB tersimpan di channel log
//                      dulu. Gagal simpan = tiket TIDAK ditutup. Dicek sekali lagi tepat sebelum channel dihapus.
const AUTO_CLOSE_ENABLED = true;                     // SAKLAR UTAMA: false = auto-close mati (tutup manual tetap pakai transcript baru)
const AUTO_CLOSE_DELAY_MS = 30 * 60 * 1000;          // hitung mundur
const AUTO_CLOSE_WARN_MS = 5 * 60 * 1000;            // pengingat 5 menit sebelum tutup
const AUTO_CLOSE_GRACE_MS = 10 * 60 * 1000;          // tambahan waktu kalau bot sempat mati / gagal
const AUTO_CLOSE_MAX_FAILS = 3;                      // gagal simpan transcript 3x -> auto-close dibatalkan
const AUTO_CLOSE_REEVAL_MS = 10 * 60 * 1000;         // tiket yang belum memenuhi syarat dicek ulang maks tiap 10 menit
const AUTO_CLOSE_MAX_PER_TICK = 3;                   // maks tiket ditutup per putaran (30 detik) -> tidak membanjiri Discord
const AUTO_CLOSE_GAP_MS = 3000;                      // jeda antar penutupan tiket
const TRANSCRIPT_LOG_CHANNEL_ID = '1490236117293862962';
const TRANSCRIPT_MAX_MESSAGES = 3000;
const TRANSCRIPT_MAX_FILE_BYTES = 8 * 1024 * 1024;   // batas aman upload bot Discord
const TRANSCRIPT_MAX_BATCH_BYTES = 8 * 1024 * 1024;

const AC_CANCEL_WORDS = /\b(jangan|jgn|jngn|gausah|ga usah|gak usah|nggak usah|ngga usah)\s*(di)?\s*(tutup|close)/i;
const AC_ATTENTION_WORDS = /(\?|bayar|payment|transfer|\btf\b|qris|\bdana\b|gopay|\bbca\b|bukti|order lagi|beli lagi|mau order|mau beli|tambah|nambah|invoice|refund|belum masuk|blm masuk|belom masuk|belum nyampe|blm nyampe|belum sampai|kurang|komplain|masalah|pending|salah)/i;

const acLocks = new Set();                 // 1 proses auto-close per tiket dalam 1 waktu
const acActiveChannels = new Set();        // tiket berstatus armed/paused (cek cepat tanpa query DB)
const acLastEval = new Map();              // channelId -> waktu evaluasi terakhir
const acStaffCache = new Map();            // userId -> { v, at }
const ticketsBeingClosed = new Set();      // kunci proses tutup (manual & otomatis)

const AC_LOCK_BUSY = Symbol('busy');      // tanda: tiket sedang diproses bagian lain
async function acWithLock(channelId, fn) {
    if (acLocks.has(channelId)) return AC_LOCK_BUSY;
    acLocks.add(channelId);
    try { return await fn(); } finally { acLocks.delete(channelId); }
}

async function acIsStaffUser(guild, member, userId) {
    if (member?.roles?.cache) return member.roles.cache.some(r => TICKET_STAFF_ROLES.includes(r.id));
    const cached = acStaffCache.get(userId);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.v;
    const m = guild ? await guild.members.fetch(userId).catch(() => null) : null;
    const v = !!m?.roles?.cache?.some(r => TICKET_STAFF_ROLES.includes(r.id));
    acStaffCache.set(userId, { v, at: Date.now() });
    return v;
}

async function acFetchChannel(channelId) {
    let gone = false;
    const channel = await client.channels.fetch(channelId).catch(err => { if (err?.code === 10003) gone = true; return null; });
    return { channel, gone };
}

// Ambil SEMUA pesan tiket (urut lama -> baru), maks TRANSCRIPT_MAX_MESSAGES
async function acFetchAllMessages(channel) {
    const all = [];
    let before;
    while (all.length < TRANSCRIPT_MAX_MESSAGES) {
        const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}), cache: false });
        if (!batch.size) break;
        all.push(...batch.values());
        if (batch.size < 100) break;
        before = batch.last().id;
    }
    // urut waktu; kalau detiknya sama, pakai ID pesan Discord (selalu berurutan)
    all.sort((a, b) => a.createdTimestamp - b.createdTimestamp || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    all.truncated = all.length >= TRANSCRIPT_MAX_MESSAGES; // riwayat lebih panjang dari batas -> pesan paling lama tidak terbaca
    return all;
}

function acIsInvoiceMessage(m) {
    return m.author?.id === client.user.id && /invoice/i.test(m.embeds?.[0]?.title || '');
}
function acIsInvoiceDone(m) {
    const footer = m.embeds?.[0]?.footer?.text || '';
    return /^✅/.test(footer) || /invoice selesai/i.test(footer);
}
// Invoice yang masih berjalan (belum Done / sedang diproses Done) -> TIDAK boleh ditutup
function acFindActiveInvoice(messages) {
    for (const m of messages) {
        if (m.author?.id !== client.user.id) continue;
        if (isUpdating.has(`inv_done_${m.id}`) || isUpdating.has(`pinv_done_${m.id}`)) return m;
        if (acIsInvoiceMessage(m) && !acIsInvoiceDone(m)) return m;
    }
    return null;
}

// Baca pesan manusia setelah waktu tertentu: siapa terakhir, ada "Jangan Tutup"?, perlu dibalas staf?
async function acClassifyActivity(guild, messages, sinceTs) {
    let last = null, cancelBy = null, pauseReason = null;
    for (const m of messages) {
        if (m.author?.bot || m.createdTimestamp <= sinceTs) continue;
        last = m;
        const text = m.content || '';
        if (AC_CANCEL_WORDS.test(text)) cancelBy = m.author.id;
        const staff = await acIsStaffUser(guild, m.member, m.author.id);
        if (staff) pauseReason = null;
        else if (m.attachments?.size > 0) pauseReason = 'pelanggan mengirim lampiran (kemungkinan bukti pembayaran)';
        else if (AC_ATTENTION_WORDS.test(text)) pauseReason = 'pelanggan mengirim pesan yang perlu dibalas staf';
    }
    return { last, cancelBy, pauseReason };
}

// --- Tampilan pengumuman auto-close ---
// viaReminder = true -> tiket ditutup karena belum vouch setelah 2x pengingat (bukan karena sudah vouch)
function acBuildNotice(buyerId, state, { closeAt = null, reason = null, viaReminder = false } = {}) {
    const ts = closeAt ? Math.floor(new Date(closeAt).getTime() / 1000) : null;
    const embed = new EmbedBuilder().setTimestamp();
    let buttonDisabled = false;
    if (state === 'armed') {
        const opening = viaReminder
            ? `Transaksi di tiket ini sudah **selesai**. Belum ada vouch setelah **2x pengingat**, jadi tiket akan ditutup otomatis. Vouch tetap bisa dikirim di <#${VOUCH_CHANNEL_ID}> kapan saja. 🙏\n\n`
            : `Transaksi di tiket ini sudah **selesai** dan **vouch sudah diterima**. Terima kasih! 🙏\n\n`;
        embed.setColor(0xFEE75C).setTitle('🔒 AUTO-CLOSE TICKET').setDescription(
            opening +
            `Tiket akan **ditutup otomatis <t:${ts}:R>** (pukul <t:${ts}:t>).\n\n` +
            `• Masih ada keperluan? Ketik **Jangan Tutup** atau tekan tombol di bawah.\n` +
            `• Sudah tidak ada keperluan? Tekan **Tutup Sekarang**.\n` +
            `• Mengirim pesan akan menunda penutupan 30 menit.\n` +
            `• Mau order lagi, kirim bukti bayar, atau ada pertanyaan? Penutupan otomatis ditunda sampai staf membalas.` +
            (reason ? `\n\n-# ${reason}` : '') +
            `\n-# Seluruh percakapan & lampiran disimpan otomatis sebelum tiket ditutup.`
        );
    } else if (state === 'paused') {
        embed.setColor(0x5865F2).setTitle('⏸️ AUTO-CLOSE DITUNDA').setDescription(
            `Penutupan otomatis **ditunda**: ${reason || 'menunggu balasan staf'}.\n\n` +
            `Hitung mundur 30 menit akan dimulai lagi setelah staf membalas.\n` +
            `Ketik **Jangan Tutup** jika tiket ini harus tetap terbuka.`
        );
    } else {
        buttonDisabled = true;
        embed.setColor(0x99AAB5).setTitle('❌ AUTO-CLOSE DIBATALKAN').setDescription(
            `Penutupan otomatis **dibatalkan**: ${reason || '-'}.\n\nTiket tetap terbuka. Staf bisa menutup tiket secara manual.`
        );
    }
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ac_cancel').setLabel('✋ Jangan Tutup').setStyle(ButtonStyle.Secondary).setDisabled(buttonDisabled),
        new ButtonBuilder().setCustomId('ac_closenow').setLabel('🔒 Tutup Sekarang').setStyle(ButtonStyle.Danger).setDisabled(buttonDisabled)
    );
    return { content: `<@${buyerId}>`, embeds: [embed], components: [row], allowedMentions: { users: [buyerId] } };
}

async function acEditNotice(ticket, state, opts = {}) {
    const noticeId = ticket?.autoClose?.noticeMessageId;
    if (!noticeId) return;
    const { channel } = await acFetchChannel(ticket.channelId);
    if (!channel) return;
    const buyerId = opts.buyerId || ticket.autoClose.buyerId || ticket.creatorId;
    const payload = acBuildNotice(buyerId, state, { viaReminder: !!ticket.autoClose.viaReminder, ...opts });
    delete payload.allowedMentions; // edit tidak perlu ping ulang
    await discordRetry(() => channel.messages.edit(noticeId, payload)).catch(() => {});
}

// --- Ubah status (atomik: hanya berlaku kalau status saat ini sesuai) ---
async function acTransition(channelId, fromStates, set) {
    return Ticket.findOneAndUpdate(
        { channelId, 'autoClose.state': { $in: fromStates } },
        { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`autoClose.${k}`, v])) },
        { returnDocument: 'after' }
    );
}

async function acCancel(channelId, reason) {
    const t = await acTransition(channelId, ['armed', 'paused'], { state: 'cancelled', reason, closeAt: null });
    acActiveChannels.delete(channelId);
    if (t) await acEditNotice(t, 'cancelled', { reason });
    return !!t;
}

async function acPause(channelId, reason) {
    const t = await acTransition(channelId, ['armed'], { state: 'paused', reason, closeAt: null, warned: false });
    if (t) await acEditNotice(t, 'paused', { reason });
}

// Edit pengumuman digabung (maks 1x per 5 detik per tiket) supaya chat ramai tidak kena batas edit Discord.
// Selalu membaca status TERBARU dari database saat edit dijalankan.
const acNoticeTimers = new Map();
function acScheduleNoticeRefresh(channelId) {
    if (acNoticeTimers.has(channelId)) return;
    acNoticeTimers.set(channelId, setTimeout(async () => {
        acNoticeTimers.delete(channelId);
        try {
            const t = await Ticket.findOne({ channelId });
            const st = t?.autoClose?.state;
            if (st === 'armed') await acEditNotice(t, 'armed', { closeAt: t.autoClose.closeAt });
            else if (st === 'paused') await acEditNotice(t, 'paused', { reason: t.autoClose.reason });
        } catch (e) {}
    }, 5000));
}

async function acRestartTimer(channelId, fromTs) {
    const closeAt = new Date(fromTs + AUTO_CLOSE_DELAY_MS);
    const t = await acTransition(channelId, ['armed', 'paused'], { state: 'armed', armedAt: new Date(fromTs), closeAt, warned: false, reason: null });
    if (t) { acActiveChannels.add(channelId); acScheduleNoticeRefresh(channelId); }
}

// HOOK: dipanggil saat ada invoice baru / Done baru / Pre-Order -> batalkan hitung mundur.
// Status kembali kosong, jadi siklus bisa berjalan lagi (Done -> vouch -> auto-close).
async function autoCloseDisarm(channelId, reason) {
    acLastEval.delete(channelId);
    const before = await Ticket.findOneAndUpdate(
        { channelId, 'autoClose.state': { $in: ['armed', 'paused', 'closing'] } },
        { $set: { 'autoClose.state': null, 'autoClose.reason': reason, 'autoClose.closeAt': null } },
        { returnDocument: 'before' }
    ).catch(() => null);
    acActiveChannels.delete(channelId);
    if (before) await acEditNotice(before, 'cancelled', { reason });
}

// --- 1. CEK SYARAT & AKTIFKAN HITUNG MUNDUR ---
// Syarat: sudah Done DAN (sudah vouch ATAU sudah lewat 2 jam sejak pengingat vouch terakhir)
async function evaluateAutoClose(channelId, force = false, attempt = 0) {
    if (!AUTO_CLOSE_ENABLED || !client.isReady()) return;
    if (!force && Date.now() - (acLastEval.get(channelId) || 0) < AUTO_CLOSE_REEVAL_MS) return;
    const result = await acWithLock(channelId, async () => {
        acLastEval.set(channelId, Date.now());
        const ticket = await Ticket.findOne({ channelId });
        if (!ticket) return;
        const st = ticket.autoClose?.state;
        if (['armed', 'paused', 'closing'].includes(st) || ticketsBeingClosed.has(channelId)) return;

        const tv = await TicketVouch.findOne({ channelId });
        if (!tv) return; // belum Done
        const viaReminder = !tv.vouched && vrReminderExpired(tv);
        if (!tv.vouched && !viaReminder) return; // belum vouch & pengingat belum selesai
        if (st === 'cancelled' && ticket.autoClose?.forDoneAt && +ticket.autoClose.forDoneAt === +tv.doneAt) return;

        const { channel } = await acFetchChannel(channelId);
        if (!channel) return;

        const messages = await acFetchAllMessages(channel);
        if (messages.truncated) return;                                                  // riwayat >3000 pesan: tidak bisa dipastikan aman -> tutup manual saja
        if (acFindActiveInvoice(messages)) return;                                       // ada invoice berjalan
        if (messages.some(m => acIsInvoiceMessage(m) && m.createdTimestamp > +tv.doneAt)) return; // invoice baru setelah transaksi yang di-vouch

        const activity = await acClassifyActivity(channel.guild, messages, +tv.doneAt);
        const buyerId = tv.buyerId || ticket.creatorId;
        const base = { forDoneAt: tv.doneAt, buyerId, warned: false, failCount: 0, noticeMessageId: null, viaReminder };

        if (activity.cancelBy) {
            ticket.autoClose = { ...base, state: 'cancelled', reason: `dibatalkan oleh <@${activity.cancelBy}> ("Jangan Tutup")` };
            await ticket.save();
            return;
        }

        const paused = !!activity.pauseReason;
        const closeAt = paused ? null : new Date(Date.now() + AUTO_CLOSE_DELAY_MS);
        const notice = await discordRetry(() => channel.send(acBuildNotice(buyerId, paused ? 'paused' : 'armed', { closeAt, reason: activity.pauseReason, viaReminder })));
        ticket.autoClose = { ...base, state: paused ? 'paused' : 'armed', armedAt: new Date(), closeAt, reason: activity.pauseReason, noticeMessageId: notice.id };
        try {
            await ticket.save();
        } catch (e) {
            await notice.delete().catch(() => {}); // jangan tinggalkan pengumuman tanpa data
            throw e;
        }
        acActiveChannels.add(channelId);
    });
    // Dipicu oleh vouch tapi tiket sedang diproses penjadwal -> coba lagi 3 detik kemudian (maks ±1 menit), jangan dilewati
    if (result === AC_LOCK_BUSY && force && attempt < 20) {
        setTimeout(() => evaluateAutoClose(channelId, true, attempt + 1).catch(() => {}), 3000);
    }
    return result;
}

// =====================================================================
// --- PENGINGAT VOUCH (tiket sudah Done tapi belum vouch) ---
// =====================================================================
// Jadwal (dihitung dari waktu kirim yang SEBENARNYA, disimpan di database):
//   Done + 2 jam                -> pengingat vouch ke-1
//   pengingat ke-1 + 24 jam     -> pengingat vouch TERAKHIR
//   pengingat terakhir + 2 jam  -> auto-close aktif (hitung mundur 30 menit + pengingat 5 menit + validasi ulang)
// Bot mati? Tahap yang tertunda dikirim saat bot online, lalu tahap berikutnya menunggu PENUH dari waktu kirim
// tersebut -> tidak ada tahap yang dilompati & tiket TIDAK pernah langsung tertutup saat bot baru nyala.
// Invoice baru selesai (Done baru) -> jadwal otomatis mulai dari awal lagi.
const VOUCH_REMINDER_ENABLED = true;                 // SAKLAR: false = pengingat vouch mati
const VOUCH_REMINDER_1_MS = 2 * 60 * 60 * 1000;      // Done -> pengingat ke-1
const VOUCH_REMINDER_2_MS = 24 * 60 * 60 * 1000;     // pengingat ke-1 -> pengingat terakhir
const VOUCH_REMINDER_CLOSE_MS = 2 * 60 * 60 * 1000;  // pengingat terakhir -> auto-close aktif
const vrLastCheck = new Map();                       // hemat request: tiket dengan invoice berjalan dicek ulang maks tiap 10 menit

// Pengingat untuk transaksi INI (bukan transaksi sebelumnya di tiket yang sama)
function vrStage(tv) {
    const same = tv.reminderDoneAt && +tv.reminderDoneAt === +tv.doneAt;
    return { r1: same ? tv.reminder1At : null, r2: same ? tv.reminder2At : null };
}
function vrReminderExpired(tv) {
    const { r2 } = vrStage(tv);
    return !!r2 && Date.now() >= +r2 + VOUCH_REMINDER_CLOSE_MS;
}

function vrBuildReminder(buyerId, final) {
    const autoCloseLine = AUTO_CLOSE_ENABLED
        ? (final
            ? `Jika belum ada vouch, tiket ini akan **ditutup otomatis sekitar <t:${Math.floor((Date.now() + VOUCH_REMINDER_CLOSE_MS) / 1000)}:R>** (dengan pemberitahuan 30 menit sebelumnya).`
            : 'Setelah vouch, tiket ini akan ditutup otomatis.')
        : '';
    const embed = new EmbedBuilder()
        .setColor(final ? 0xED4245 : 0xFEE75C)
        .setTitle(final ? '⏰ PENGINGAT TERAKHIR: VOUCH' : '📣 PENGINGAT VOUCH')
        .setDescription(
            `Halo <@${buyerId}>! Pesanan kamu sudah **selesai** ✅\n\n` +
            `Bantu kami dengan copy text dan kirim vouch ke <#${VOUCH_CHANNEL_ID}> ya. Teks vouch-nya sudah ada di atas, tinggal salin & kirim. 🙏\n\n` +
            (autoCloseLine ? `${autoCloseLine}\n` : '') +
            `-# Masih ada keperluan di tiket ini? Ketik **Jangan Tutup**.`
        )
        .setTimestamp();
    return { content: `<@${buyerId}>`, embeds: [embed], allowedMentions: { users: [buyerId] } };
}

async function processVouchReminder(tvLean) {
    if (!VOUCH_REMINDER_ENABLED || !client.isReady() || tvLean.vouched) return;
    const channelId = tvLean.channelId;
    let triggerAutoClose = false;

    await acWithLock(channelId, async () => {
        const tv = await TicketVouch.findOne({ channelId });          // data terbaru
        if (!tv || tv.vouched) return;
        const { r1, r2 } = vrStage(tv);
        const now = Date.now();

        // Tahap 3: pengingat terakhir sudah lewat 2 jam -> serahkan ke auto-close
        if (r2) { if (now >= +r2 + VOUCH_REMINDER_CLOSE_MS) triggerAutoClose = true; return; }

        const dueAt = r1 ? +r1 + VOUCH_REMINDER_2_MS : +tv.doneAt + VOUCH_REMINDER_1_MS;
        if (now < dueAt) return;                                     // belum waktunya
        if (now - (vrLastCheck.get(channelId) || 0) < 10 * 60 * 1000) return;
        vrLastCheck.set(channelId, now);

        const ticket = await Ticket.findOne({ channelId });
        if (!ticket) return;
        // Pelanggan/staf sudah minta "Jangan Tutup" untuk transaksi ini -> tidak perlu diingatkan
        if (ticket.autoClose?.state === 'cancelled' && +ticket.autoClose.forDoneAt === +tv.doneAt) return;

        const { channel, gone } = await acFetchChannel(channelId);
        if (gone) { await TicketVouch.deleteOne({ channelId }).catch(() => {}); return; }
        if (!channel) return;                                        // Discord gangguan -> coba lagi nanti

        // Hanya untuk tiket yang invoicenya SUDAH Done: ada invoice berjalan / invoice baru -> jangan kirim
        const messages = await acFetchAllMessages(channel);
        if (acFindActiveInvoice(messages)) return;
        if (messages.some(m => acIsInvoiceMessage(m) && m.createdTimestamp > +tv.doneAt)) return;

        const buyerId = tv.buyerId || ticket.creatorId;
        const final = !!r1;
        // Kirim DULU, baru simpan. Kalau bot mati di antaranya, paling buruk pengingat terkirim 2x (bukan terlewat).
        await discordRetry(() => channel.send(vrBuildReminder(buyerId, final)));
        const set = final
            ? { reminderDoneAt: tv.doneAt, reminder2At: new Date() }
            : { reminderDoneAt: tv.doneAt, reminder1At: new Date(), reminder2At: null };
        await TicketVouch.updateOne({ channelId, doneAt: tv.doneAt }, { $set: set });
    });

    if (triggerAutoClose) await evaluateAutoClose(channelId);
}

// --- 2. AKTIVITAS DI TIKET SELAMA HITUNG MUNDUR (dipanggil dari messageCreate) ---
async function handleAutoCloseActivity(message) {
    try {
        if (!acActiveChannels.has(message.channel.id) || message.author.bot) return;
        const channelId = message.channel.id;
        const text = message.content || '';

        if (AC_CANCEL_WORDS.test(text)) {
            if (await acCancel(channelId, `dibatalkan oleh <@${message.author.id}> ("Jangan Tutup")`)) {
                await message.react('✅').catch(() => {});
            }
            return;
        }

        const staff = await acIsStaffUser(message.guild, message.member, message.author.id);
        if (!staff && message.attachments.size > 0) return acPause(channelId, 'pelanggan mengirim lampiran (kemungkinan bukti pembayaran)');
        if (!staff && AC_ATTENTION_WORDS.test(text)) return acPause(channelId, 'pelanggan mengirim pesan yang perlu dibalas staf');

        if (staff) return acRestartTimer(channelId, message.createdTimestamp);          // staf membalas -> lanjut / ulang 30 menit
        const t = await Ticket.findOne({ channelId, 'autoClose.state': 'armed' });       // pesan biasa pelanggan -> ulang 30 menit
        if (t) await acRestartTimer(channelId, message.createdTimestamp);
    } catch (e) {
        console.error('Auto-close activity error:', e.message);
    }
}

// --- 3. TOMBOL "JANGAN TUTUP" ---
async function handleAutoCloseCancelButton(interaction) {
    const channelId = interaction.channel.id;
    const ticket = await Ticket.findOne({ channelId });
    const staff = await acIsStaffUser(interaction.guild, interaction.member, interaction.user.id);
    const allowed = staff || [ticket?.autoClose?.buyerId, ticket?.creatorId].includes(interaction.user.id);
    if (!allowed) {
        return interaction.reply({ content: '❌ Hanya pembeli tiket ini atau staf yang bisa membatalkan.', flags: MessageFlags.Ephemeral });
    }
    await interaction.deferUpdate().catch(() => {});
    const ok = await acCancel(channelId, `dibatalkan oleh <@${interaction.user.id}> (tombol)`);
    await interaction.followUp({
        content: ok ? '✅ Penutupan otomatis dibatalkan. Tiket tetap terbuka.' : 'ℹ️ Penutupan otomatis sudah tidak aktif.',
        flags: MessageFlags.Ephemeral
    }).catch(() => {});
}

// --- 3b. TOMBOL "TUTUP SEKARANG" (pembeli / staf, dengan konfirmasi) ---
async function acCanAct(interaction) {
    const ticket = await Ticket.findOne({ channelId: interaction.channel.id });
    const staff = await acIsStaffUser(interaction.guild, interaction.member, interaction.user.id);
    return { ticket, allowed: staff || [ticket?.autoClose?.buyerId, ticket?.creatorId].includes(interaction.user.id) };
}
async function handleAutoCloseNowButton(interaction) {
    const id = interaction.customId;
    if (id === 'ac_closenow_no') {
        return interaction.update({ content: '👍 Oke, tiket tidak ditutup.', components: [] }).catch(() => {});
    }
    // jawab Discord dulu (server lambat -> tidak "interaction failed"), baru cek data
    try {
        if (id === 'ac_closenow') await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        else await interaction.deferUpdate();
    } catch (e) { return; }
    const say = (content, components = []) => interaction.editReply({ content, components }).catch(() => {});
    const { ticket, allowed } = await acCanAct(interaction);
    if (!allowed) return say('❌ Hanya pembeli tiket ini atau staf yang bisa menutup tiket.');
    if (!['armed', 'paused'].includes(ticket?.autoClose?.state)) {
        return say('ℹ️ Penutupan otomatis sudah tidak aktif (dibatalkan / ada transaksi baru), jadi tiket tidak bisa ditutup dari tombol ini. Minta staf menutup tiket ya.');
    }
    if (id === 'ac_closenow') {
        return say('⚠️ **Yakin tutup tiket ini sekarang?**\nSeluruh percakapan & lampiran disimpan dulu, lalu tiket dihapus. Tiket yang sudah ditutup tidak bisa dibuka lagi.', [
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('ac_closenow_yes').setLabel('Ya, tutup sekarang').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId('ac_closenow_no').setLabel('Batal').setStyle(ButtonStyle.Secondary)
            )
        ]);
    }
    // ac_closenow_yes
    await say('🔒 Menyimpan percakapan & menutup tiket...');
    const res = await acCloseNow(interaction.channel.id, interaction.user.id);
    if (!res.ok) await say(`❌ Tiket **tidak** ditutup: ${res.reason}.`);
}
async function acCloseNow(channelId, userId) {
    const out = await acWithLock(channelId, async () => {
        // atomik: hanya kalau auto-close masih aktif (klik ganda / "Jangan Tutup" bersamaan -> hanya satu yang jalan)
        const before = await Ticket.findOneAndUpdate(
            { channelId, 'autoClose.state': { $in: ['armed', 'paused'] } },
            { $set: { 'autoClose.state': 'closing' } },
            { returnDocument: 'before' }
        );
        if (!before) return { ok: false, reason: 'penutupan otomatis sudah tidak aktif' };
        const prevState = before.autoClose.state;
        const restore = () => acTransition(channelId, ['closing'], { state: prevState }).catch(() => {});
        try {
            const { channel, gone } = await acFetchChannel(channelId);
            if (gone) { acActiveChannels.delete(channelId); await acTransition(channelId, ['closing'], { state: null }); return { ok: true }; }
            if (!channel) { await restore(); return { ok: false, reason: 'Discord sedang gangguan, coba lagi sebentar' }; }
            const tv = await TicketVouch.findOne({ channelId });
            if (!tv || +tv.doneAt !== +before.autoClose.forDoneAt) { await restore(); return { ok: false, reason: 'ada transaksi baru di tiket ini' }; }
            const messages = await acFetchAllMessages(channel);
            if (messages.truncated) { await restore(); return { ok: false, reason: 'riwayat tiket terlalu panjang, minta staf menutup manual' }; }
            if (acFindActiveInvoice(messages)) { await restore(); return { ok: false, reason: 'masih ada invoice yang berjalan' }; }
            if (messages.some(m => acIsInvoiceMessage(m) && m.createdTimestamp > +tv.doneAt)) { await restore(); return { ok: false, reason: 'ada invoice baru' }; }
            const ticket = await Ticket.findOne({ channelId });
            const result = await closeTicketWithTranscript(channel, ticket || before, {
                closedByText: `<@${userId}> (Tutup Sekarang)`,
                messages,
                strictAttachments: true, // bukti bayar wajib tersalin sebelum tiket dihapus
                beforeDelete: async (lastMessageId) => {
                    const fresh = await Ticket.findOne({ channelId });
                    if (fresh?.autoClose?.state !== 'closing') return 'status tiket berubah';
                    const newer = [...(await channel.messages.fetch({ limit: 50, after: lastMessageId, cache: false })).values()];
                    if (newer.some(m => m.author.id === client.user.id && acIsInvoiceMessage(m))) return 'ada invoice baru';
                    if (newer.some(m => !m.author.bot && m.attachments?.size > 0)) return 'ada lampiran baru (mungkin bukti bayar)';
                    return null;
                }
            });
            if (!result.ok) { await restore(); return { ok: false, reason: result.reason }; }
            return { ok: true };
        } catch (e) {
            console.error(`Tutup Sekarang gagal di ${channelId}:`, e.message);
            await restore();
            return { ok: false, reason: 'terjadi gangguan, coba lagi' };
        }
    });
    if (out === AC_LOCK_BUSY) return { ok: false, reason: 'tiket sedang diproses, coba lagi beberapa detik lagi' };
    return out;
}

// --- 4. PENUTUPAN (dengan validasi ulang menyeluruh) ---
async function finalizeAutoClose(channelId) {
    return acWithLock(channelId, async () => {
        const ticket = await Ticket.findOneAndUpdate(
            { channelId, 'autoClose.state': 'armed', 'autoClose.closeAt': { $lte: new Date() } },
            { $set: { 'autoClose.state': 'closing' } },
            { returnDocument: 'after' }
        );
        if (!ticket) return;
        const backToArmed = (ms, extra = {}) => acTransition(channelId, ['closing'], { state: 'armed', closeAt: new Date(Date.now() + ms), warned: false, ...extra });

        try {
            const { channel, gone } = await acFetchChannel(channelId);
            if (gone) { acActiveChannels.delete(channelId); await acTransition(channelId, ['closing'], { state: null }); return; }
            if (!channel) { await backToArmed(2 * 60 * 1000); return; } // Discord gangguan -> coba lagi 2 menit

            const disarm = async (reason) => {
                await acTransition(channelId, ['closing'], { state: null, reason, closeAt: null });
                acActiveChannels.delete(channelId);
                await acEditNotice(ticket, 'cancelled', { reason: `${reason}. Auto-close akan aktif lagi setelah transaksi selesai & di-vouch` });
            };

            // a. Vouch masih untuk transaksi yang sama?
            const tv = await TicketVouch.findOne({ channelId });
            if (!tv || +tv.doneAt !== +ticket.autoClose.forDoneAt || (!tv.vouched && !vrReminderExpired(tv))) return disarm('ada transaksi baru yang belum di-vouch');
            // c. Invoice berjalan / invoice baru?
            const messages = await acFetchAllMessages(channel);
            if (messages.truncated) return disarm('riwayat tiket terlalu panjang (>3000 pesan), mohon tutup manual');
            if (acFindActiveInvoice(messages)) return disarm('ada invoice yang masih berjalan');
            if (messages.some(m => acIsInvoiceMessage(m) && m.createdTimestamp > +tv.doneAt)) return disarm('ada invoice baru');
            // d. Aktivitas yang mungkin terlewat (bot mati / Discord gangguan)
            const activity = await acClassifyActivity(channel.guild, messages, +ticket.autoClose.armedAt);
            if (activity.cancelBy) {
                await acTransition(channelId, ['closing'], { state: 'cancelled', reason: 'dibatalkan ("Jangan Tutup")', closeAt: null });
                acActiveChannels.delete(channelId);
                await acEditNotice(ticket, 'cancelled', { reason: `dibatalkan oleh <@${activity.cancelBy}> ("Jangan Tutup")` });
                return;
            }
            if (activity.pauseReason) {
                await acTransition(channelId, ['closing'], { state: 'paused', reason: activity.pauseReason, closeAt: null });
                await acEditNotice(ticket, 'paused', { reason: activity.pauseReason });
                return;
            }
            if (activity.last && Date.now() < activity.last.createdTimestamp + AUTO_CLOSE_DELAY_MS) {
                const closeAt = new Date(activity.last.createdTimestamp + AUTO_CLOSE_DELAY_MS);
                await acTransition(channelId, ['closing'], { state: 'armed', closeAt, armedAt: activity.last.createdAt, warned: false });
                await acEditNotice(ticket, 'armed', { closeAt });
                return;
            }

            // e. Pengingat WAJIB sudah terkirim sebelum tutup (penjadwal bisa tertunda saat banyak tiket ditutup)
            if (!ticket.autoClose.warned) {
                const closeAt = new Date(Date.now() + AUTO_CLOSE_WARN_MS);
                await acTransition(channelId, ['closing'], { state: 'armed', closeAt, warned: true });
                await acSendWarning(channel, ticket, +closeAt);
                await acEditNotice(ticket, 'armed', { closeAt });
                return;
            }

            // f. Semua aman -> simpan transcript lalu tutup
            const result = await closeTicketWithTranscript(channel, ticket, {
                closedByText: '🤖 Otomatis (Auto-Close)',
                messages,
                strictAttachments: true,
                beforeDelete: async (lastMessageId) => {
                    const fresh = await Ticket.findOne({ channelId });
                    if (fresh?.autoClose?.state !== 'closing') return 'status auto-close berubah';
                    const newer = [...(await channel.messages.fetch({ limit: 50, after: lastMessageId, cache: false })).values()];
                    if (newer.some(m => !m.author.bot)) return 'ada pesan baru di tiket';
                    if (newer.some(m => m.author.id === client.user.id)) return 'ada aktivitas baru dari bot / command (mis. invoice baru)';
                    return null;
                }
            });

            if (!result.ok) {
                if (result.activity) { await backToArmed(AUTO_CLOSE_DELAY_MS, { armedAt: new Date() }); await acEditNotice(ticket, 'armed', { closeAt: new Date(Date.now() + AUTO_CLOSE_DELAY_MS) }); return; }
                const fails = (ticket.autoClose.failCount || 0) + 1;
                if (fails >= AUTO_CLOSE_MAX_FAILS) {
                    await acTransition(channelId, ['closing'], { state: 'cancelled', failCount: fails, reason: 'gagal menyimpan transcript' });
                    acActiveChannels.delete(channelId);
                    await acEditNotice(ticket, 'cancelled', { reason: `transcript gagal disimpan ${fails}x (${result.reason}) — mohon tutup manual oleh staf` });
                } else {
                    await backToArmed(AUTO_CLOSE_GRACE_MS, { failCount: fails });
                }
            }
        } catch (e) {
            console.error(`Auto-close gagal di ${channelId}:`, e.message);
            await backToArmed(AUTO_CLOSE_GRACE_MS).catch(() => {});
        }
    });
}

// --- 5. TRANSCRIPT LENGKAP + TUTUP TIKET (dipakai tutup MANUAL & OTOMATIS) ---
function acFmtTime(d) {
    return new Date(d).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function acFmtSize(bytes) {
    return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function buildTicketTranscript(channel, ticketData, messages, closedByText) {
    const names = new Map();
    for (const m of messages) names.set(m.author.id, m.author.username);
    const resolve = (txt) => String(txt || '')
        .replace(/<@!?(\d+)>/g, (s, id) => `@${names.get(id) || client.users.cache.get(id)?.username || `user(${id})`}`)
        .replace(/<@&(\d+)>/g, (s, id) => `@${channel.guild.roles.cache.get(id)?.name || 'role'}`)
        .replace(/<#(\d+)>/g, (s, id) => `#${channel.guild.channels.cache.get(id)?.name || id}`)
        .replace(/<a?:(\w+):\d+>/g, ':$1:')
        .replace(/<t:(\d+)(:\w)?>/g, (s, t) => acFmtTime(Number(t) * 1000));

    const files = [];
    const lines = [];
    const bar = '='.repeat(64);
    lines.push(bar, ` TRANSCRIPT TIKET: #${channel.name}`, bar);
    lines.push(`Pembuat tiket : @${names.get(ticketData.creatorId) || client.users.cache.get(ticketData.creatorId)?.username || '-'} (${ticketData.creatorId})`);
    lines.push(`Tipe          : ${String(ticketData.ticketType || '-').toUpperCase()}`);
    lines.push(`Diklaim oleh  : ${ticketData.claimedBy ? `@${names.get(ticketData.claimedBy) || client.users.cache.get(ticketData.claimedBy)?.username || ticketData.claimedBy}` : '-'}`);
    lines.push(`Dibuka        : ${acFmtTime(ticketData.createdAt || channel.createdAt)}`);
    lines.push(`Ditutup       : ${acFmtTime(Date.now())}`);
    lines.push(`Ditutup oleh  : ${resolve(closedByText).replace(/[🤖]/gu, '').trim()}`);
    const attachCount = messages.reduce((n, m) => n + (m.attachments?.size || 0), 0);
    lines.push(`Jumlah pesan  : ${messages.length} | Lampiran: ${attachCount}`);
    if (messages.truncated) lines.push(`⚠️ PERHATIAN  : riwayat tiket lebih dari ${TRANSCRIPT_MAX_MESSAGES} pesan, hanya ${TRANSCRIPT_MAX_MESSAGES} pesan terakhir yang tersimpan`);
    lines.push(bar, '');

    for (const m of messages) {
        const body = [];
        if (m.content) body.push(...resolve(m.content).split('\n'));
        for (const e of m.embeds || []) {
            body.push(`┌─ [EMBED] ${resolve(e.title || e.author?.name || '')}`);
            if (e.description) body.push(...resolve(e.description).split('\n').map(l => `│ ${l}`));
            for (const f of e.fields || []) body.push(`│ ${resolve(f.name)}: ${resolve(f.value).replace(/\n/g, ' / ')}`);
            if (e.image?.url) body.push(`│ 🖼️ Gambar: ${e.image.url}`);
            if (e.footer?.text) body.push(`│ (${resolve(e.footer.text)})`);
            body.push('└─');
        }
        for (const a of m.attachments?.values?.() || []) {
            const num = String(files.length + 1).padStart(3, '0');
            const safeName = String(a.name || 'file').replace(/[^\w.\-]+/g, '_').slice(-80);
            const tooBig = (a.size || 0) > TRANSCRIPT_MAX_FILE_BYTES;
            files.push({ num, url: a.url, name: `${num}_${safeName}`, size: a.size || 0, tooBig });
            body.push(`📎 [Lampiran #${num}] ${a.name} (${acFmtSize(a.size || 0)})${tooBig ? ` — TERLALU BESAR untuk diunggah ulang, link asli: ${a.url}` : ' — salinan ada di channel log'}`);
        }
        for (const s of m.stickers?.values?.() || []) body.push(`[Sticker: ${s.name}]`);
        if (m.editedTimestamp) body.push('(diedit)');
        if (!body.length) body.push('[pesan sistem / kosong]');
        lines.push(`[${acFmtTime(m.createdAt)}] ${m.author.username}${m.author.bot ? ' [BOT]' : ''}: ${body[0]}`);
        for (const l of body.slice(1)) lines.push(`    ${l}`);
    }
    return { text: lines.join('\n'), files, attachCount };
}

async function closeTicketWithTranscript(channel, ticketData, { closedByText, messages = null, strictAttachments = false, beforeDelete = null }) {
    const channelId = channel.id;
    if (ticketsBeingClosed.has(channelId)) return { ok: false, reason: 'tiket sedang dalam proses ditutup' };
    ticketsBeingClosed.add(channelId);
    closingTicketChannels.add(channelId); // jangan dipindah kategori saat sedang ditutup
    try {
        const logChannel = await client.channels.fetch(TRANSCRIPT_LOG_CHANNEL_ID).catch(() => null);
        if (!logChannel) return { ok: false, reason: 'channel log transcript tidak bisa diakses' };

        const msgs = messages || await acFetchAllMessages(channel);
        const lastMessageId = msgs.length ? msgs[msgs.length - 1].id : channelId;
        const { text, files, attachCount } = buildTicketTranscript(channel, ticketData, msgs, closedByText);

        const created = ticketData.createdAt ? new Date(ticketData.createdAt).getTime() : channel.createdTimestamp;
        const durasiMs = Date.now() - created;
        const logEmbed = new EmbedBuilder()
            .setColor(0xED4245)
            .setTitle(`📑 Transcript: ${channel.name}`)
            .addFields(
                { name: '👤 Pembuat Tiket', value: `<@${ticketData.creatorId}>`, inline: true },
                { name: '🛠️ Ditangani Oleh', value: ticketData.claimedBy ? `<@${ticketData.claimedBy}>` : '*Tidak ada yang claim*', inline: true },
                { name: '🔒 Ditutup Oleh', value: closedByText, inline: true },
                { name: '⏱️ Durasi Tiket', value: `${Math.floor(durasiMs / 3600000)} Jam, ${Math.floor((durasiMs % 3600000) / 60000)} Menit`, inline: true },
                { name: '📜 Tipe Via', value: `**${String(ticketData.ticketType || '-').toUpperCase()}**`, inline: true },
                { name: '💬 Isi', value: `${msgs.length} pesan · ${attachCount} lampiran`, inline: true }
            )
            .setFooter({ text: 'VibeBlox Auto-Transcript' })
            .setTimestamp();

        // a. Transcript WAJIB tersimpan
        const txt = new AttachmentBuilder(Buffer.from(text, 'utf-8'), { name: `${channel.name}-transcript.txt` });
        const logMsg = await discordRetry(() => logChannel.send({ embeds: [logEmbed], files: [txt] }));

        // b. Salin semua lampiran (bukti bayar, dll) — diunduh satu per satu, dikirim per batch (hemat RAM)
        const failed = [];
        let batch = [], batchBytes = 0, batchFrom = null;
        const flush = async () => {
            if (!batch.length) return;
            const label = `📎 Lampiran **${channel.name}** #${batchFrom}–#${batch[batch.length - 1].num}`;
            const payloadFiles = batch.map(b => new AttachmentBuilder(b.buf, { name: b.name }));
            await discordRetry(() => logChannel.send({ content: label, files: payloadFiles, reply: { messageReference: logMsg.id, failIfNotExists: false } }));
            batch = []; batchBytes = 0; batchFrom = null;
        };
        for (const f of files) {
            if (f.tooBig) continue;
            let buf = null;
            for (let i = 0; i < 2 && !buf; i++) {
                buf = await axios.get(f.url, { responseType: 'arraybuffer', timeout: 30000, maxContentLength: TRANSCRIPT_MAX_FILE_BYTES + 1024 })
                    .then(r => Buffer.from(r.data)).catch(() => null);
            }
            if (!buf) { failed.push(f); continue; }
            if (batch.length >= 10 || batchBytes + buf.length > TRANSCRIPT_MAX_BATCH_BYTES) {
                try { await flush(); } catch (e) { failed.push(...batch); batch = []; batchBytes = 0; batchFrom = null; }
            }
            if (!batchFrom) batchFrom = f.num;
            batch.push({ ...f, buf });
            batchBytes += buf.length;
        }
        try { await flush(); } catch (e) { failed.push(...batch); }

        if (failed.length) {
            const list = failed.map(f => `#${f.num} ${f.url}`).join('\n').slice(0, 1800);
            await logChannel.send({ content: `⚠️ ${failed.length} lampiran **${channel.name}** gagal disalin. Link asli (bisa kedaluwarsa):\n${list}` }).catch(() => {});
            if (strictAttachments) {
                await logChannel.send({ content: `ℹ️ Auto-close **${channel.name}** dibatalkan sementara karena lampiran belum tersalin. Transcript di atas hanya cadangan.` }).catch(() => {});
                return { ok: false, reason: `${failed.length} lampiran gagal disalin` };
            }
        }

        // c. Cek terakhir sebelum hapus (khusus auto-close): ada pesan/invoice baru selama transcript dibuat?
        if (beforeDelete) {
            const blocker = await beforeDelete(lastMessageId);
            if (blocker) {
                await logChannel.send({ content: `ℹ️ Auto-close **${channel.name}** dibatalkan (${blocker}). Transcript di atas hanya cadangan, tiket masih terbuka.` }).catch(() => {});
                return { ok: false, reason: blocker, activity: true };
            }
        }

        // d. Hapus channel DULU, baru data database (kalau hapus channel gagal, data tiket tetap utuh)
        await discordRetry(() => channel.delete()).catch(e => { if (e?.code !== 10003) throw e; }); // 10003 = channel sudah terhapus -> berhasil
        acActiveChannels.delete(channelId);
        try {
            const removed = await InvoiceTracker.deleteMany({ channelId });
            if (removed.deletedCount > 0) schedulePanelStockUpdate();
        } catch (e) {}
        await TicketVouch.deleteOne({ channelId }).catch(() => {});
        await Ticket.deleteOne({ channelId }).catch(() => {});
        return { ok: true };
    } catch (e) {
        console.error(`Gagal menutup tiket ${channel?.name}:`, e.message);
        return { ok: false, reason: e.message };
    } finally {
        ticketsBeingClosed.delete(channelId);
        closingTicketChannels.delete(channelId);
    }
}

async function acSendWarning(channel, ticket, closeAtMs) {
    const buyerId = ticket.autoClose?.buyerId || ticket.creatorId;
    await channel.send({ content: `<@${buyerId}> ⏰ Tiket ini akan **ditutup otomatis <t:${Math.floor(closeAtMs / 1000)}:R>**. Ketik **Jangan Tutup** jika masih ada keperluan.`, allowedMentions: { users: [buyerId] } }).catch(() => {});
}

// --- 6. PENJADWAL (tahan restart: semua status ada di database) ---
let acTickRunning = false;
async function autoCloseTick() {
    if (!client.isReady() || acTickRunning) return;
    acTickRunning = true;
    try {
        const now = Date.now();
        const armed = await Ticket.find({ 'autoClose.state': 'armed' });
        const due = [];
        // 1) Pengingat dulu (ringan) untuk SEMUA tiket, supaya tidak tertahan antrean penutupan
        for (const t of armed) {
            acActiveChannels.add(t.channelId);
            const closeAt = t.autoClose.closeAt ? +t.autoClose.closeAt : 0;
            if (!closeAt || !AUTO_CLOSE_ENABLED) continue; // saklar dimatikan -> tidak ada tiket yang ditutup otomatis
            if (closeAt <= now) { due.push({ channelId: t.channelId, closeAt }); continue; }
            if (!t.autoClose.warned && closeAt - now <= AUTO_CLOSE_WARN_MS) {
                const upd = await Ticket.findOneAndUpdate({ channelId: t.channelId, 'autoClose.state': 'armed', 'autoClose.warned': false }, { $set: { 'autoClose.warned': true } }, { returnDocument: 'after' });
                if (upd) {
                    const { channel } = await acFetchChannel(t.channelId);
                    if (channel) await acSendWarning(channel, t, closeAt);
                }
            }
        }
        // 2) Tutup satu per satu, maks AUTO_CLOSE_MAX_PER_TICK per putaran (sisanya putaran berikutnya)
        due.sort((a, b) => a.closeAt - b.closeAt);
        for (const d of due.slice(0, AUTO_CLOSE_MAX_PER_TICK)) {
            await finalizeAutoClose(d.channelId);
            await sleep(AUTO_CLOSE_GAP_MS);
        }
        for (const [id, c] of acStaffCache) if (now - c.at > 60 * 60 * 1000) acStaffCache.delete(id);
    } catch (e) {
        console.error('Auto-close tick error:', e.message);
    } finally {
        acTickRunning = false;
    }
}

let acSweepRunning = false;
async function autoCloseSweep() {
    if (!client.isReady() || acSweepRunning) return;
    acSweepRunning = true;
    try {
        // Semua tiket yang sudah Done: yang sudah vouch -> cek auto-close; yang belum -> proses pengingat vouch
        const list = await TicketVouch.find({}).lean();
        for (const v of list) {
            try {
                if (v.vouched) await evaluateAutoClose(v.channelId);
                else await processVouchReminder(v);
            } catch (e) {
                console.error(`Auto-close/pengingat vouch gagal di ${v.channelId}:`, e.message); // 1 tiket error tidak menghentikan tiket lain
            }
        }
        for (const [id, at] of acLastEval) if (Date.now() - at > 60 * 60 * 1000) acLastEval.delete(id);
        for (const [id, at] of vrLastCheck) if (Date.now() - at > 60 * 60 * 1000) vrLastCheck.delete(id);
    } catch (e) {
        console.error('Auto-close sweep error:', e.message);
    } finally {
        acSweepRunning = false;
    }
}
// Saat bot online: pulihkan status. Hitung mundur yang "terlewat" saat bot mati TIDAK langsung ditutup,
// tapi diberi tambahan 10 menit + pengumuman diperbarui (semua dicek ulang sebelum tutup).
async function autoCloseRecover() {
    try {
        const list = await Ticket.find({ 'autoClose.state': { $in: ['armed', 'paused', 'closing'] } });
        for (const t of list) {
            acActiveChannels.add(t.channelId);
            const st = t.autoClose.state;
            const overdue = st === 'armed' && t.autoClose.closeAt && +t.autoClose.closeAt < Date.now() + 60 * 1000;
            if (st === 'closing' || overdue) {
                const closeAt = new Date(Date.now() + AUTO_CLOSE_GRACE_MS);
                const upd = await acTransition(t.channelId, ['armed', 'closing'], { state: 'armed', closeAt, warned: false });
                if (upd) await acEditNotice(upd, 'armed', { closeAt, reason: 'Bot sempat offline, jadwal penutupan diperpanjang.' });
            }
        }
        if (list.length) console.log(`✅ Auto-close: ${list.length} tiket dipulihkan setelah bot online.`);
    } catch (e) {
        console.error('Auto-close recover error:', e.message);
    }
}

client.once('ready', () => {
    setTimeout(async () => {
        await autoCloseRecover();
        setInterval(autoCloseTick, 30 * 1000);
        setInterval(autoCloseSweep, 2 * 60 * 1000);
        autoCloseSweep();
    }, 20000); // tunggu cache & pemindaian vouch selesai
});

// === EVENT: INTERAKSI SLASH COMMANDS & BUTTON ===
const isUpdating = new Set();

// ===== Tombol Done TIDAK BOLEH macet di "⏳ Processing..." =====
const DONE_FINISHED = /^✅ .*Selesai/; // footer invoice yang sudah selesai ("✅ Invoice Selesai" / "✅ Partner Invoice Selesai")
// Nyalakan lagi tombol Done (dicoba 3x; gagal dicatat ke log, tidak ditelan diam-diam). Invoice yang sudah selesai tidak disentuh.
async function restoreDoneButton(channel, msgId, partner = false) {
    for (let i = 0; i < 3; i++) {
        try {
            const msg = await channel.messages.fetch(msgId);
            if (DONE_FINISHED.test(msg.embeds?.[0]?.footer?.text || '')) return true;
            const rows = msg.components.map(row => {
                const r = ActionRowBuilder.from(row);
                r.components.forEach(btn => {
                    const id = btn.data.custom_id || '';
                    if (id.startsWith(partner ? 'pinv_done' : 'inv_done')) btn.setDisabled(false).setLabel('✅ Done');
                    if (partner && id.startsWith('pinv_cancel')) btn.setDisabled(false);
                });
                return r;
            });
            await msg.edit({ components: rows });
            return true;
        } catch (e) {
            if (e?.code === 10008 || e?.code === 10003) return false; // invoice / channel sudah dihapus
            console.error(`[DONE] Gagal menyalakan lagi tombol Done (percobaan ${i + 1}):`, e?.code || '', e?.message);
            await new Promise(r => setTimeout(r, 1500 * (i + 1)));
        }
    }
    return false;
}
// Penjaga: Done ditekan tapi tidak diselesaikan (pesan pilihan ditutup / error / bot lambat) ->
// setelah 3 menit tombol Done kembali aktif sendiri (kecuali sedang diproses atau invoice sudah selesai).
const doneWatch = new Map();
function stopDoneWatch(msgId) { clearTimeout(doneWatch.get(msgId)); doneWatch.delete(msgId); }
function watchDoneButton(channel, msgId, partner = false) {
    stopDoneWatch(msgId);
    const fire = async () => {
        const key = `${partner ? 'pinv' : 'inv'}:${msgId}`;
        if (FX?.isDoneRunning(key)) { doneWatch.set(msgId, setTimeout(fire, 60 * 1000)); return; }
        doneWatch.delete(msgId);
        isUpdating.delete(`${partner ? 'pinv' : 'inv'}_done_${msgId}`);
        await restoreDoneButton(channel, msgId, partner);
    };
    doneWatch.set(msgId, setTimeout(fire, +process.env.DONE_WATCH_MS || 3 * 60 * 1000));
}
// Bot menyala: tombol Done invoice yang tertinggal "Processing..." (mis. bot restart di tengah Done) dinyalakan lagi
async function healStuckDoneButtons() {
    if (!FX) return;
    const recs = await InvoiceRecord.find({ status: { $in: ['open', 'waiting', 'paid'] }, createdAt: { $gte: new Date(Date.now() - 14 * 24 * 3600 * 1000) } })
        .select('channelId messageId').lean().catch(() => []);
    let healed = 0;
    for (const r of recs) {
        try {
            const ch = await client.channels.fetch(r.channelId).catch(() => null);
            const msg = ch ? await ch.messages.fetch(r.messageId).catch(() => null) : null;
            if (!msg || DONE_FINISHED.test(msg.embeds?.[0]?.footer?.text || '')) continue;
            const stuck = msg.components.some(row => (row.components || []).some(b => (b.customId || b.data?.custom_id || b.custom_id || '').startsWith('inv_done') && (b.disabled ?? b.data?.disabled)));
            if (stuck && await restoreDoneButton(ch, r.messageId)) healed++;
            await new Promise(res => setTimeout(res, 1000)); // pelan-pelan (rate limit Discord)
        } catch (e) { /* lewati */ }
    }
    if (healed) console.log(`🔧 [DONE] ${healed} tombol Done yang macet dinyalakan lagi.`);
}
client.once('ready', () => setTimeout(() => healStuckDoneButtons().catch(() => {}), +process.env.DONE_HEAL_MS || 60 * 1000));
let linkCommunityActive = false;
let isCheckingEligible = false;
let isCheckingTransaksi = false;
const transaksiCache = new Map();
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));


// =====================================================================
// === HELPER: ULANGI AKSI DISCORD YANG GAGAL SEMENTARA ===
// =====================================================================
// Dipakai invoice: kalau koneksi ke Discord putus/lambat sesaat, aksi diulang otomatis.
// Error yang PERMANEN (pesan sudah dihapus, interaksi kadaluarsa, tidak ada izin) tidak diulang.
// Penambahan uang ATOMIK + "cap" nomor invoice (doneKeys):
//  - $inc di database: 2 invoice pembeli yang sama di-Done bersamaan tidak saling menimpa
//  - cap invoice: penambahan untuk invoice yang SAMA hanya terjadi 1x, walau Done diulang setelah error/timeout
async function incOnce(Model, filter, field, amount, key, keep) {
    const upd = { $inc: { [field]: amount }, $push: { doneKeys: { $each: [key], $slice: -keep } } };
    for (let attempt = 0; attempt < 3; attempt++) {
        const doc = await Model.findOneAndUpdate({ ...filter, doneKeys: { $ne: key } }, upd, { returnDocument: 'after' });
        if (doc) return doc;                                        // ditambahkan sekarang
        const cur = await Model.findOne(filter);
        if (cur && (cur.doneKeys || []).includes(key)) return cur; // SUDAH pernah ditambahkan untuk invoice ini -> tidak dobel
        if (!cur) {
            try { await Model.create({ ...filter, [field]: 0 }); } // data belum ada (pembeli/partner baru) -> buat, lalu ulangi
            catch (e) { if (e?.code !== 11000) throw e; }          // dibuat proses lain bersamaan -> ulangi saja
        }
    }
    throw new Error(`Gagal menambah ${field} (${key})`);
}
const addSpend = (key, userId, amount) => incOnce(User, { userId }, 'uangMasuk', amount, key, 300);
const addStoreIncome = (key, amount) => incOnce(Store, { storeId: 'VIBEBLOX_FINANCE' }, 'totalUangMasuk', amount, key, 1000);
const addPartnerIncome = (key, partnerId, amount) => incOnce(Partner, { partnerId }, 'totalUangMasuk', amount, key, 300);

async function discordRetry(fn, tries = 3) {
    let lastErr;
    for (let attempt = 1; attempt <= tries; attempt++) {
        try {
            return await fn();
        } catch (e) {
            lastErr = e;
            if ([10008, 10015, 10062, 50001, 50013, 50035].includes(e?.code)) break;
            if (attempt < tries) await sleep(1000 * attempt);
        }
    }
    throw lastErr;
}

// Kirim invoice (embed + tombol) SEKALIGUS dalam 1 edit, dengan cadangan edit lewat channel.
// Kalau tetap gagal, pesan setengah jadi dihapus & staf diberi tahu -> tidak ada lagi invoice tanpa tombol.
async function sendInvoiceMessage(interaction, messageId, payload, commandName) {
    try {
        await discordRetry(() => interaction.editReply(payload));
        return true;
    } catch (e1) {
        try {
            await discordRetry(() => interaction.channel.messages.edit(messageId, payload), 2);
            return true;
        } catch (e2) {
            console.error(`❌ Gagal kirim invoice (${commandName}):`, e1?.message, '|', e2?.message);
            await interaction.channel.messages.delete(messageId).catch(() => {});
            await interaction.followUp({
                content: `❌ Invoice gagal dibuat karena gangguan koneksi Discord. Silakan jalankan \`${commandName}\` lagi.`,
                flags: MessageFlags.Ephemeral
            }).catch(() => {});
            return false;
        }
    }
}

// =====================================================================
// === ANTREAN AKUN DUMMY ROBLOX ===
// =====================================================================
// SEMUA request yang memakai akun dummy (cookie) lewat 1 antrean ini, satu per satu, dengan jeda:
//   - prioritas 'high'   : saldo Group Funds untuk Panel Stock (cepat, ±1 detik)
//   - prioritas 'normal' : /cek-eligible & /cek-transaksi pelanggan (urut sesuai waktu masuk)
//   - prioritas 'low'    : scan pending Robux (background, mengalah ke pelanggan)
// Jadi akun dummy TIDAK PERNAH dipakai 2 proses bersamaan.
const RBX_GAP_MS = 1200;                       // jeda setelah 1 pengecekan pelanggan selesai
const RBX_MAX_WAIT_MS = 10 * 60 * 1000;        // token interaksi Discord cuma hidup 15 menit
const RBX_MAX_CUSTOMER_JOBS = 30;              // maks antrean pelanggan sekaligus
const RBX_MAX_JOBS_PER_USER = 3;               // maks pengecekan per orang yang sedang antre
const RBX_PRIORITY = { high: 0, normal: 1, low: 2 };

const rbxQueue = [];
let rbxActive = null;
let rbxNextAllowedAt = 0;
let rbxWorkerRunning = false;
let rbxWake = null;
const rbxLastCheckByKey = new Map();           // cooldownKey -> waktu pengecekan terakhir selesai
const rbxAvgDuration = { elig: 4000, tx: 15000 }; // rata-rata durasi (ms), diperbarui otomatis

function rbxWakeUp() {
    if (rbxWake) { const wake = rbxWake; rbxWake = null; wake(); }
}

// Waktu paling cepat job boleh jalan (jeda per-orang, pengganti pesan "tunggu X detik")
function rbxJobReadyAt(job) {
    if (!job.cooldownKey) return 0;
    return (rbxLastCheckByKey.get(job.cooldownKey) || 0) + (job.cooldownMs || 0);
}

function rbxPickNext(now) {
    const seenKeys = new Set();
    let best = null;
    for (const job of rbxQueue) {
        if (job.cooldownKey) {
            if (seenKeys.has(job.cooldownKey)) continue; // pengecekan dia sebelumnya harus jalan duluan
            seenKeys.add(job.cooldownKey);
            if (rbxJobReadyAt(job) > now) continue;      // masih dalam jeda per-orang
        }
        if (!best || RBX_PRIORITY[job.priority] < RBX_PRIORITY[best.priority]) best = job;
    }
    return best;
}

async function rbxWorker() {
    if (rbxWorkerRunning) return;
    rbxWorkerRunning = true;
    try {
        while (rbxQueue.length > 0) {
            const now = Date.now();

            // Pelanggan yang menunggu terlalu lama dikeluarkan (token Discord hampir habis)
            for (const job of [...rbxQueue]) {
                if (job.maxWaitMs && now - job.enqueuedAt > job.maxWaitMs) {
                    rbxQueue.splice(rbxQueue.indexOf(job), 1);
                    job.reject(new Error('RBX_TIMEOUT'));
                }
            }
            if (rbxQueue.length === 0) break;

            const job = rbxPickNext(now);
            const gapLeft = Math.max(rbxNextAllowedAt, rbxPauseUntil) - now; // jeda normal / rem darurat 429
            if (!job || gapLeft > 0) {
                rbxNotifyAll();
                let waitMs = 5000;
                if (gapLeft > 0) waitMs = Math.min(waitMs, gapLeft);
                if (!job) {
                    const soonest = Math.min(...rbxQueue.map(rbxJobReadyAt));
                    if (Number.isFinite(soonest)) waitMs = Math.min(waitMs, soonest - now);
                }
                await new Promise(resolve => { rbxWake = resolve; setTimeout(resolve, Math.max(waitMs, 50)); });
                rbxWake = null;
                continue;
            }

            rbxQueue.splice(rbxQueue.indexOf(job), 1);
            rbxActive = job;
            job.startedAt = Date.now();
            rbxNotifyAll();
            try {
                job.resolve(await job.run());
            } catch (e) {
                job.reject(e);
            } finally {
                const duration = Date.now() - job.startedAt;
                if (job.kind && rbxAvgDuration[job.kind]) {
                    rbxAvgDuration[job.kind] = Math.round(rbxAvgDuration[job.kind] * 0.7 + duration * 0.3);
                }
                if (job.cooldownKey) rbxLastCheckByKey.set(job.cooldownKey, Date.now());
                rbxNextAllowedAt = Date.now() + (job.gapAfter ?? RBX_GAP_MS);
                rbxActive = null;
            }
        }
    } finally {
        rbxWorkerRunning = false;
    }
}

// Masukkan 1 pekerjaan ke antrean. Mengembalikan job (job.promise = hasilnya).
function rbxCreateJob({ priority = 'normal', run, gapAfter, kind, cooldownKey, cooldownMs, maxWaitMs }) {
    const job = { priority, run, gapAfter, kind, cooldownKey, cooldownMs, maxWaitMs, enqueuedAt: Date.now() };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    rbxQueue.push(job);
    rbxWakeUp();
    rbxWorker();
    return job;
}

// Versi singkat untuk proses internal bot (panel stock & scan pending)
function rbxRun(options) {
    return rbxCreateJob(options).promise;
}

// --- REM DARURAT: kalau Roblox membalas 429 ("terlalu banyak request"), SEMUA pemakaian akun dummy
//     otomatis istirahat (sesuai header retry-after dari Roblox, default 30 detik, maks 2 menit) ---
let rbxPauseUntil = 0;
function rbxIsPaused() {
    return Date.now() < rbxPauseUntil;
}
axios.interceptors.response.use(res => res, err => {
    const status = err?.response?.status;
    const url = String(err?.config?.url || '');
    if (status === 429 && /roblox\.com|roproxy\.com/.test(url)) {
        const retryAfter = Number(err.response.headers?.['retry-after']);
        const pauseMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 120000) : 30000;
        if (!rbxIsPaused()) console.warn(`⚠️ [ROBLOX] Kena rate limit (429). Antrean akun dummy istirahat ${Math.round(pauseMs / 1000)} detik.`);
        rbxPauseUntil = Math.max(rbxPauseUntil, Date.now() + pauseMs);
        rbxNotifyAll();
    }
    return Promise.reject(err);
});

// --- PEMBERSIH MEMORI (penting untuk VPS RAM kecil): buang cache & catatan jeda yang sudah kedaluwarsa ---
setInterval(() => {
    const now = Date.now();
    for (const [key, val] of eligibilityCache) if (now - val.timestamp > (val.ttl || 3600000)) eligibilityCache.delete(key);
    for (const [key, val] of transaksiCache) if (now - val.timestamp > 900000) transaksiCache.delete(key);
    for (const [key, at] of rbxLastCheckByKey) if (now - at > 10 * 60 * 1000) rbxLastCheckByKey.delete(key);
}, 10 * 60 * 1000);

// --- Tampilan "loading antrean" untuk pelanggan ---
function rbxCustomerJobsInOrder() {
    const list = [];
    if (rbxActive?.customer) list.push(rbxActive);
    for (const job of rbxQueue) if (job.customer) list.push(job);
    return list;
}

function rbxFormatEta(ms) {
    const sec = Math.max(5, Math.round(ms / 5000) * 5);
    return sec < 60 ? `± ${sec} detik` : `± ${Math.round(sec / 60)} menit`;
}

function rbxBuildLoadingText(job, phase, position, etaMs, readyAt) {
    const title = job.kind === 'tx' ? 'cek transaksi' : 'cek eligible';
    const user = `👤 Username: \`${job.label}\``;
    const hint = '-# Tidak perlu ketik ulang command. Hasil akan muncul otomatis di pesan ini.';
    if (phase === 'running') {
        return `🔍 **Sedang ${title}...**\n${user}\n-# Biasanya selesai dalam beberapa detik.`;
    }
    if (phase === 'behindOwn') {
        return `⏳ **Menunggu pengecekan kamu sebelumnya selesai**\n${user}\n-# Pengecekan dijalankan satu per satu. Tidak perlu ketik ulang command, hasil akan muncul otomatis di pesan ini.`;
    }
    if (phase === 'cooldown') {
        return `⏳ **Menunggu jeda antar pengecekan**\n${user}\n🕐 Mulai otomatis <t:${Math.ceil(readyAt / 1000)}:R>\n-# Jeda ini menjaga sistem tetap aman. Tidak perlu ketik ulang command, hasil akan muncul otomatis di pesan ini.`;
    }
    return `⏳ **Kamu masuk antrean ${title}**\n${user}\n📍 Posisi antrean: **#${position}**\n🕐 Perkiraan mulai: ${rbxFormatEta(etaMs)}\n${hint}`;
}

// Kirim edit ke pesan pelanggan secara BERURUTAN (edit lama tidak bisa menimpa hasil akhir)
function rbxQueueEdit(sub, payloadFn) {
    sub.chain = sub.chain.then(async () => {
        if (sub.dead) return;
        const payload = payloadFn();
        if (!payload) return;
        await sub.interaction.editReply(payload);
    }).catch(() => {});
}

function rbxNotifyAll() {
    const now = Date.now();
    const jobs = rbxCustomerJobsInOrder();
    let etaMs = 0;
    if (rbxActive) {
        const avg = rbxAvgDuration[rbxActive.kind] || 5000;
        etaMs = Math.max(avg - (now - rbxActive.startedAt), 1000) + (rbxActive.gapAfter ?? RBX_GAP_MS);
    } else {
        etaMs = Math.max(Math.max(rbxNextAllowedAt, rbxPauseUntil) - now, 0);
    }

    const seenOwners = new Set();
    jobs.forEach((job, index) => {
        // Tampilan dibuat STABIL: selama masih dalam jeda per-orang -> selalu tampil "menunggu jeda",
        // setelah jeda selesai -> tampil posisi antrean. Tidak bolak-balik.
        let phase = 'queued';
        const readyAt = rbxJobReadyAt(job);
        if (job === rbxActive) phase = 'running';
        else if (job.cooldownKey && seenOwners.has(job.cooldownKey)) phase = 'behindOwn'; // pengecekan dia sebelumnya belum selesai
        else if (readyAt > now) phase = 'cooldown';
        if (job.cooldownKey) seenOwners.add(job.cooldownKey);

        const key = phase === 'cooldown' ? `cooldown|${readyAt}` : (phase === 'behindOwn' ? 'behindOwn' : `${phase}|${index + 1}`);
        const text = rbxBuildLoadingText(job, phase, index + 1, etaMs, readyAt);
        for (const sub of job.subscribers) {
            if (sub.done || sub.lastKey === key) continue;
            sub.lastKey = key;
            rbxQueueEdit(sub, () => (sub.done ? null : { content: text, embeds: [] }));
        }

        if (job !== rbxActive) etaMs += (rbxAvgDuration[job.kind] || 5000) + RBX_GAP_MS;
    });
}

// Job tertahan oleh pemiliknya sendiri (jeda per-orang / pengecekan dia sebelumnya belum selesai)?
function rbxIsBlockedByOwner(job) {
    if (job === rbxActive || !job.cooldownKey) return false;
    if (rbxActive && rbxActive.cooldownKey === job.cooldownKey) return true;
    const idx = rbxQueue.indexOf(job);
    if (rbxQueue.some((j, i) => i < idx && j.cooldownKey === job.cooldownKey)) return true;
    return rbxJobReadyAt(job) > Date.now();
}

function rbxMakeSubscriber(interaction) {
    const sub = { interaction, userId: interaction.user.id, done: false, dead: false, lastKey: null };
    sub.chain = interaction.deferReply().then(() => {}).catch(err => {
        sub.dead = true;
        console.error('Gagal defer interaksi antrean:', err?.message);
    });
    return sub;
}

function rbxDeliver(job, payload) {
    job.delivered = true;
    for (const sub of job.subscribers) {
        sub.done = true;
        rbxQueueEdit(sub, () => ({ content: payload.content ?? '', embeds: payload.embeds ?? [] }));
    }
}

// Pintu masuk untuk /cek-eligible & /cek-transaksi
async function enqueueCustomerCheck({ interaction, kind, label, dedupeKey, cooldownKey, cooldownMs, run }) {
    const userId = interaction.user.id;
    const customerJobs = rbxCustomerJobsInOrder().filter(j => !j.delivered);

    // a) Username yang SAMA sedang diantre/dicek -> ikut dapat hasilnya, akun dummy tidak mengecek 2x.
    //    (Tidak ikut menumpang kalau pengecekan itu sedang tertahan jeda milik orang lain.)
    const sameUsernameJobs = customerJobs.filter(j => j.dedupeKey === dedupeKey);
    if (sameUsernameJobs.some(j => j.subscribers.some(s => s.userId === userId))) {
        return interaction.reply({ content: `⏳ Username \`${label}\` sudah ada di antrean kamu. Hasilnya akan muncul di pesan sebelumnya.`, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
    const existing = sameUsernameJobs.find(j => !rbxIsBlockedByOwner(j));
    if (existing) {
        existing.subscribers.push(rbxMakeSubscriber(interaction));
        rbxNotifyAll();
        return;
    }

    // b) Batas antrean per orang & total
    const mine = customerJobs.filter(j => j.ownerId === userId).length;
    if (mine >= RBX_MAX_JOBS_PER_USER) {
        return interaction.reply({ content: `⏳ Kamu masih punya **${mine} pengecekan** di antrean. Tunggu salah satunya selesai dulu, ya.`, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
    if (customerJobs.length >= RBX_MAX_CUSTOMER_JOBS) {
        return interaction.reply({ content: '⏳ Antrean pengecekan sedang penuh. Silakan coba lagi 1-2 menit lagi.', flags: MessageFlags.Ephemeral }).catch(() => {});
    }

    const subscriber = rbxMakeSubscriber(interaction); // defer langsung (wajib < 3 detik)
    const job = rbxCreateJob({ priority: 'normal', kind, cooldownKey, cooldownMs, maxWaitMs: RBX_MAX_WAIT_MS, run });
    job.customer = true;
    job.label = label;
    job.dedupeKey = dedupeKey;
    job.ownerId = userId;
    job.subscribers = [subscriber];

    job.promise
        .then(payload => rbxDeliver(job, payload))
        .catch(err => {
            if (err?.message === 'RBX_TIMEOUT') {
                rbxDeliver(job, { content: '⌛ Antrean sedang sangat ramai dan pengecekan kamu belum sempat diproses. Silakan jalankan command-nya lagi.' });
            } else {
                console.error('Error antrean pengecekan:', err?.response?.data || err?.message);
                rbxDeliver(job, { content: '❌ Terjadi gangguan komunikasi dengan server Roblox saat ini. Coba beberapa saat lagi.' });
            }
        });

    rbxNotifyAll();
}

// =====================================================================
// === PENGECEKAN ELIGIBLE (dijalankan oleh antrean) ===
// =====================================================================
async function runEligibilityCheck(targetUsername, cacheKey) {
    // Sudah ada hasil segar (dicek pelanggan lain barusan) -> pakai itu, tidak perlu ke Roblox lagi
    const fresh = eligibilityCache.get(cacheKey);
    if (fresh && Date.now() - fresh.timestamp < (fresh.ttl || 3600000)) {
        return { embeds: [EmbedBuilder.from(fresh.embed).setFooter({ text: 'Roblox Eligibility Checker • (Data Cached)' })] };
    }
    try {
        // Dapatkan User ID Roblox
        let userRes;
        try {
            userRes = await axios.post('https://users.roblox.com/v1/usernames/users', { usernames: [targetUsername], excludeBannedUsers: true });
        } catch (err) {
            console.log("API Asli Gagal (ID), mencoba RoProxy...");
            userRes = await axios.post('https://users.roproxy.com/v1/usernames/users', { usernames: [targetUsername], excludeBannedUsers: true });
        }

        if (!userRes.data?.data?.length) {
            return { content: `❌ Username **${targetUsername}** tidak ditemukan di Roblox.` };
        }

        const userId = userRes.data.data[0].id;
        const actualUsername = userRes.data.data[0].name;
        const actualDisplayName = String(userRes.data.data[0].displayName || actualUsername).replace(/`/g, "'");

        await sleep(200); // request publik (tanpa cookie akun dummy)

        // Ambil Avatar
        let avatarUrl = null;
        try {
            const avaRes = await axios.get(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userId}&size=150x150&format=Png&isCircular=false`);
            avatarUrl = avaRes.data.data[0].imageUrl;
        } catch (e) {}

        await sleep(200); // request publik (tanpa cookie akun dummy)

        // Cek Daftar Grup User
        let groupsRes;
        try {
            groupsRes = await axios.get(`https://groups.roblox.com/v2/users/${userId}/groups/roles`);
        } catch (err) {
            console.log("API Asli Gagal (Grup), mencoba RoProxy...");
            groupsRes = await axios.get(`https://groups.roproxy.com/v2/users/${userId}/groups/roles`);
        }

        const userGroups = groupsRes.data.data.map(g => g.group.id.toString());

        const targetGroups = [
            { id: '1064667246', shortName: 'BEJIRLAH', url: 'https://www.roblox.com/communities/1064667246/BEJIRLAH-Community' },
            { id: '1108229986', shortName: 'Vandamoy', url: 'https://www.roblox.com/id/communities/1108229986/Vandamoy' },
            { id: '653724099', shortName: 'Maycomn', url: 'https://www.roblox.com/communities/653724099/Maycomn' },
            { id: '617301345', shortName: 'Vibies', url: 'https://www.roblox.com/id/communities/617301345/VibeBlox-Community' },
            { id: '1080653338', shortName: 'LemonY', url: 'https://www.roblox.com/id/communities/1080653338/LemonY-Studio' }
        ];

        const formatWaktu = (isoString) => {
            const d = new Date(isoString);
            return d.toLocaleString('id-ID', { day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Jakarta' }).replace(/\./g, ':') + ' WIB';
        };

        const getRemainingTime = (targetDate) => {
            const diff = targetDate.getTime() - Date.now();
            if (diff <= 0) return "0 Detik";
            const d = Math.floor(diff / (1000 * 60 * 60 * 24));
            const h = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
            const m = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
            const s = Math.floor((diff % (1000 * 60)) / 1000);
            const res = [];
            if (d > 0) res.push(`${d} Hari`);
            if (h > 0) res.push(`${h} Jam`);
            if (m > 0) res.push(`${m} Menit`);
            if (s > 0 || res.length === 0) res.push(`${s} Detik`);
            return res.join(' ');
        };

        const embed = new EmbedBuilder()
            .setTitle(`⏳ Eligibility Status`)
            .addFields(
                { name: '👤 Username', value: `\`${actualUsername}\``, inline: true },
                { name: '🏷️ Display Name', value: `\`${actualDisplayName}\``, inline: true }
            )
            .setFooter({ text: 'Roblox Eligibility Checker' })
            .setTimestamp();

        if (avatarUrl) embed.setThumbnail(avatarUrl);

        let overallColor = 0xFF0000; // Merah (belum join sama sekali)
        let hasEligible = false;
        let hasPending = false;
        let hadLookupError = false; // ada data yang gagal ditarik -> hasil TIDAK disimpan ke cache

        const emojiNotJoin = '<:notjoin:1530931902985277521>';
        const emojiEligible = '<a:eligible:1502074502228738098>';
        const emojiPending = '<:pending:1530933220726804603>';

        for (let i = 0; i < targetGroups.length; i++) {
            const grp = targetGroups[i];
            let fieldValue;

            if (!userGroups.includes(grp.id)) {
                fieldValue = `${emojiNotJoin} Belum Bergabung`;
            } else {
                // FITUR: daftar join 16 hari terakhir sudah tersimpan -> tidak perlu request audit-log per orang
                const fxJoin = FX ? await FX.eligible.cachedJoinFresh(grp.id, userId).catch(() => null) : null; // baru join -> daftar diperbarui dulu
                if (!fxJoin) await sleep(350); // request audit-log (pakai cookie akun dummy)
                try {
                    if (!fxJoin && rbxIsPaused()) throw new Error('RBX_PAUSED'); // sedang kena rate limit -> jangan tambah request
                    const auditRes = fxJoin
                        ? { data: { data: fxJoin.joinMs ? [{ created: new Date(fxJoin.joinMs).toISOString() }] : [] } }
                        : await axios.get(`https://groups.roblox.com/v1/groups/${grp.id}/audit-log?actionType=JoinGroup&userId=${userId}&limit=10`, {
                            headers: { 'Cookie': `.ROBLOSECURITY=${process.env.ROBLOX_COOKIE}` }
                        });

                    if (auditRes.data && auditRes.data.data && auditRes.data.data.length > 0) {
                        const rawJoin = auditRes.data.data[0].created;
                        const joinDate = new Date(rawJoin);
                        const eligibleDate = new Date(joinDate.getTime() + (14 * 24 * 60 * 60 * 1000));
                        if (new Date() >= eligibleDate) {
                            hasEligible = true;
                            fieldValue = `📆 Join: \`${formatWaktu(rawJoin)}\`\n${emojiEligible} **ELIGIBLE** *(sejak ${formatWaktu(eligibleDate)})*`;
                        } else {
                            hasPending = true;
                            fieldValue = `📆 Join: \`${formatWaktu(rawJoin)}\`\n${emojiPending} **PENDING** — Sisa \`${getRemainingTime(eligibleDate)}\``;
                        }
                    } else {
                        hasEligible = true; // tertimbun = otomatis eligible
                        fieldValue = `${emojiEligible} **ELIGIBLE** *(tergabung > 14 hari)*`;
                    }
                } catch (e) {
                    hadLookupError = true;
                    hasEligible = true; // asumsi positif jika API Roblox nyangkut tapi user ada di grup
                    fieldValue = `⚠️ **User ada di dalam grup** *(Gagal narik tanggal. Silakan cek manual).*`;
                }
            }

            embed.addFields({ name: `🏢 Community ${i + 1}`, value: `[**${grp.shortName}**](${grp.url})\n${fieldValue}\n\u200b`, inline: false });
        }

        if (hasEligible) overallColor = 0x57F287;      // Hijau
        else if (hasPending) overallColor = 0xFFA500;  // Orange
        embed.setColor(overallColor);

        // Cache: 1 jam. Kalau ada status PENDING, cukup 10 menit (sisa waktunya berubah terus).
        // Kalau ada data yang GAGAL ditarik, jangan di-cache -> pengecekan berikutnya ambil data baru.
        if (!hadLookupError) {
            eligibilityCache.set(cacheKey, {
                embed: embed.toJSON(),
                timestamp: Date.now(),
                ttl: hasPending ? 600000 : 3600000
            });
        }

        return { embeds: [embed] };
    } catch (error) {
        console.error("Eligible Check Error ASLI:", error.response?.data || error.message);
        return { content: '❌ Terjadi gangguan komunikasi dengan server Roblox saat ini. Coba beberapa saat lagi.' };
    }
}

// =====================================================================
// === PENGECEKAN TRANSAKSI PAYOUT (dijalankan oleh antrean) ===
// =====================================================================
async function runTransactionCheck(targetUsername, cacheKey, requesterTag) {
    const fresh = transaksiCache.get(cacheKey);
    if (fresh && Date.now() - fresh.timestamp < 900000) {
        return { embeds: [EmbedBuilder.from(fresh.embed).setFooter({ text: 'Roblox Transaction Checker • (Data Cached)' })] };
    }
    try {
        let userRes;
        try {
            userRes = await axios.post('https://users.roblox.com/v1/usernames/users', { usernames: [targetUsername], excludeBannedUsers: true });
        } catch (err) {
            userRes = await axios.post('https://users.roproxy.com/v1/usernames/users', { usernames: [targetUsername], excludeBannedUsers: true });
        }

        if (!userRes.data?.data?.length) {
            return { content: `❌ Username **${targetUsername}** tidak ditemukan di Roblox.` };
        }

        const userId = userRes.data.data[0].id;
        const actualUsername = userRes.data.data[0].name;
        const actualDisplayName = userRes.data.data[0].displayName || actualUsername;

        await sleep(200); // request publik (tanpa cookie akun dummy)

        let avatarUrl = null;
        try {
            const avaRes = await axios.get(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userId}&size=150x150&format=Png&isCircular=false`);
            avatarUrl = avaRes.data.data[0].imageUrl;
        } catch (e) {}

        const targetGroups = [
            { id: '1064667246', name: 'Community 1 (BEJIRLAH)' },
            { id: '1108229986', name: 'Community 2 (Vandamoy)' },
            { id: '653724099', name: 'Community 3 (Maycomn)' },
            { id: '617301345', name: 'Community 4 (Vibies)' },
            { id: '1080653338', name: 'Community 5 (LemonY)' }
        ];
        const now = Date.now();
        const cutoffOldest = now - (10 * 24 * 60 * 60 * 1000); // batas 10 hari ke belakang

        const embed = new EmbedBuilder()
            .setTitle('🧾 Transaksi Robux Checker')
            .addFields({ name: '👤 Username', value: `\`${actualUsername}\``, inline: false })
            .setColor(0x5865F2)
            .setFooter({ text: `Diminta oleh ${requesterTag} • Roblox Transaction Checker` })
            .setTimestamp();
        if (avatarUrl) embed.setThumbnail(avatarUrl);

        let grandTotal = 0;
        let anyFetchFailed = false; // ada community yang gagal -> hasil TIDAK disimpan ke cache
        const namesToMatch = [actualUsername.toLowerCase(), actualDisplayName.toLowerCase()];

        for (const grp of targetGroups) {
            await sleep(400); // jeda antar community (pakai cookie akun dummy)

            const totals = { p1_3: 0, p4_6: 0, p7_10: 0 };
            let fetchFailed = false;
            let reachedPageLimit = false;

            try {
                let cursor = '';
                let page = 0;
                const maxPages = 40;

                while (page < maxPages) {
                    if (rbxIsPaused()) throw new Error('RBX_PAUSED'); // sedang kena rate limit -> berhenti
                    const url = `https://groups.roblox.com/v1/groups/${grp.id}/audit-log?actionType=${encodeURIComponent('Spend Group Funds')}&limit=100${cursor ? `&cursor=${cursor}` : ''}`;
                    const auditRes = await axios.get(url, {
                        headers: { 'Cookie': `.ROBLOSECURITY=${process.env.ROBLOX_COOKIE}` }
                    });

                    const entries = auditRes.data?.data || [];
                    if (entries.length === 0) break;

                    let stop = false;
                    for (const entry of entries) {
                        const createdTime = new Date(entry.created).getTime();
                        if (createdTime < cutoffOldest) { stop = true; break; }

                        // Format: "one-time payout of Robux from group funds to Nama1 (1,000), Nama2 (2,000)"
                        const itemDesc = entry.description?.ItemDescription || '';
                        const pairRegex = /([A-Za-z0-9_]+)\s*\(([\d,]+)\)/g;
                        let match;
                        while ((match = pairRegex.exec(itemDesc)) !== null) {
                            const recipientName = match[1].toLowerCase();
                            const recipientAmount = parseInt(match[2].replace(/,/g, ''), 10) || 0;
                            if (namesToMatch.includes(recipientName)) {
                                const ageDays = (now - createdTime) / (1000 * 60 * 60 * 24);
                                if (ageDays <= 3) totals.p1_3 += recipientAmount;
                                else if (ageDays <= 6) totals.p4_6 += recipientAmount;
                                else if (ageDays <= 10) totals.p7_10 += recipientAmount;
                            }
                        }
                    }

                    if (stop) break;
                    cursor = auditRes.data?.nextPageCursor;
                    if (!cursor) break;

                    page++;
                    if (page >= maxPages) reachedPageLimit = true;
                    await sleep(350);
                }
            } catch (e) {
                console.error(`Gagal ambil audit log payout ${grp.name}:`, e.response?.data || e.message);
                fetchFailed = true;
            }

            if (fetchFailed) {
                anyFetchFailed = true;
                embed.addFields({ name: `🏢 ${grp.name}`, value: '⚠️ Gagal mengambil data (cek console log bot).\n\u200b', inline: false });
            } else {
                const totalGrp = totals.p1_3 + totals.p4_6 + totals.p7_10;
                grandTotal += totalGrp;
                const warning = reachedPageLimit ? '\n⚠️ *Data mungkin belum lengkap (terpotong di halaman ke-40).*' : '';
                embed.addFields({
                    name: `🏢 ${grp.name}`,
                    value: `📅 **1-3 Hari:** \`${totals.p1_3.toLocaleString('id-ID')} Robux\`\n📅 **4-6 Hari:** \`${totals.p4_6.toLocaleString('id-ID')} Robux\`\n📅 **7-10 Hari:** \`${totals.p7_10.toLocaleString('id-ID')} Robux\`\n📊 **Total: \`${totalGrp.toLocaleString('id-ID')} Robux\`**${warning}\n\u200b`,
                    inline: false
                });
            }
        }

        embed.addFields({ name: '📊 Total Keseluruhan (10 Hari)', value: `\`${grandTotal.toLocaleString('id-ID')} Robux\``, inline: false });

        if (!anyFetchFailed) transaksiCache.set(cacheKey, { embed: embed.toJSON(), timestamp: Date.now() });
        return { embeds: [embed] };
    } catch (error) {
        console.error("Transaksi Check Error:", error.response?.data || error.message);
        return { content: '❌ Terjadi gangguan komunikasi dengan server Roblox saat ini. Coba beberapa saat lagi.' };
    }
}

// ==================================================
// --- RESTOCK: KONSTANTA & HELPER ---
// ==================================================
// Tambah community baru cukup nambah 1 baris di sini — TIDAK perlu ubah command/choices Discord.
const RESTOCK_COMMUNITIES = {
    1: { name: 'BEJIRLAH', groupId: '1064667246' },
    2: { name: 'Vandamoy', groupId: '1108229986' },
    3: { name: 'Maycomn', groupId: '653724099' },
    4: { name: 'Vibies', groupId: '617301345' },
    5: { name: 'LemonY', groupId: '1080653338' }
};

// "1,3" -> [1, 3] (nomor valid saja, dedup, urut)
function parseCommunityNumbers(raw) {
    const nums = raw.split(',')
        .map(s => parseInt(s.trim(), 10))
        .filter(n => !isNaN(n) && RESTOCK_COMMUNITIES[n]);
    return [...new Set(nums)].sort((a, b) => a - b);
}

// [1, 3] -> "Community 1 dan 3" | [1,2,3] -> "Community 1, 2, dan 3"
function formatCommunityList(nums) {
    if (nums.length === 0) return '-';
    if (nums.length === 1) return `Community ${nums[0]} (${RESTOCK_COMMUNITIES[nums[0]].name})`;
    const names = nums.map(n => `${n} (${RESTOCK_COMMUNITIES[n].name})`);
    const last = names.pop();
    return `Community ${names.join(', ')} dan ${last}`;
}

// Jumlah hari valid di suatu bulan (termasuk cek tahun kabisat untuk Februari)
function daysInMonth(yyyy, mm) {
    return new Date(Date.UTC(yyyy, mm, 0)).getUTCDate(); // mm di sini 1-based
}

// "02-08-2026 17:00" -> Date (WIB / UTC+7)
function parseRestockDate(raw) {
    const match = raw.trim().match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const [, dd, mm, yyyy, hh, min] = match.map(Number);
    if (mm < 1 || mm > 12 || hh > 23 || min > 59) return null;
    if (dd < 1 || dd > daysInMonth(yyyy, mm)) return null; // tolak tanggal yg gak ada, misal 31 Februari
    // Dibuat sebagai WIB (UTC+7) secara eksplisit, terlepas timezone server hosting
    const utcMs = Date.UTC(yyyy, mm - 1, dd, hh - 7, min, 0);
    const date = new Date(utcMs);
    if (isNaN(date.getTime())) return null;
    return date;
}

// Format tanggal jadi "2026-08-22 06:00 WIB"
function formatWIB(date) {
    const wib = new Date(date.getTime() + (7 * 60 * 60 * 1000));
    const pad = (n) => String(n).padStart(2, '0');
    return `${wib.getUTCFullYear()}-${pad(wib.getUTCMonth() + 1)}-${pad(wib.getUTCDate())} ${pad(wib.getUTCHours())}:${pad(wib.getUTCMinutes())} WIB`;
}

// Countdown asli real-time: "3d 17h 38m 30s left until 2026-08-22 06:00 WIB"
function formatCountdown(targetDate) {
    const diffMs = targetDate.getTime() - Date.now();
    if (diffMs <= 0) return null; // sudah lewat waktu
    const totalSec = Math.floor(diffMs / 1000);
    const d = Math.floor(totalSec / 86400);
    const h = Math.floor((totalSec % 86400) / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return `${d}d ${h}h ${m}m ${s}s left`;
}

// Ambil saldo Group Funds LIVE via API Roblox (pakai cookie dummy yang sama dengan cek-eligible/cek-transaksi)
async function fetchGroupFunds(groupId) {
    try {
        const res = await axios.get(`https://economy.roblox.com/v1/groups/${groupId}/currency`, {
            headers: { 'Cookie': `.ROBLOSECURITY=${process.env.ROBLOX_COOKIE}` }
        });
        return typeof res.data?.robux === 'number' ? res.data.robux : null;
    } catch (e) {
        return null; // gagal ambil -> field ini dilewati aja di embed, tidak fatal
    }
}


// ==================================================
// --- PANEL STOCK: PENDING ROBUX PER COMMUNITY (dari riwayat transaksi) ---
// ==================================================
// Dibaca dari riwayat transaksi "Sale" tiap community (akun dummy, cookie sama dengan cek-eligible).
// Status di web Roblox:
//   "Pending"           -> isPending: true  -> dihitung sebagai pending
//   "Dibayar"           -> isPending: false -> sudah masuk Dana Komunitas, tidak dihitung
//   "Dana Dikembalikan" -> dana batal masuk -> dicatat kecil, tidak dihitung pending
// Discan TERPISAH tiap 5 menit (bukan tiap 20 detik seperti saldo) supaya tidak kena rate limit Roblox.
const PENDING_LOOKBACK_DAYS = 45;              // transaksi lebih lama dari ini dianggap pasti sudah selesai
const PENDING_MAX_PAGES = 40;                  // pengaman: maks 40 x 100 transaksi per community per scan
const PENDING_REFRESH_MS = 5 * 60 * 1000;      // scan ulang tiap 5 menit
const pendingCache = {};                       // { [nomorCommunity]: { pending, pendingCount, refundedCount, refundedAmount, ok } }
let pendingLastUpdated = null;
let isPendingScanRunning = false;
let pendingSampleLogged = false;

const sleepMs = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Deteksi status "Dana Dikembalikan".
// Nama field-nya tidak didokumentasikan resmi oleh Roblox, jadi dicek dari beberapa kemungkinan sekaligus.
function isRefundedTx(tx) {
    if (!tx) return false;
    if (tx.isRefunded === true || tx.refunded === true || tx.isReverted === true || tx.isReversed === true) return true;
    const status = String(tx.transactionStatus ?? tx.status ?? tx.state ?? tx.saleStatus ?? '').toLowerCase();
    return /refund|revers|revert|cancel|chargeback|dikembalikan/.test(status);
}

async function fetchGroupPendingInfo(groupId) {
    const cutoff = Date.now() - PENDING_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
    const info = { pending: 0, pendingCount: 0, refundedCount: 0, refundedAmount: 0 };
    let cursor = '';
    let pagesWithoutPending = 0; // berhenti lebih awal kalau sudah lewat zona pending

    for (let page = 0; page < PENDING_MAX_PAGES; page++) {
        const url = `https://economy.roblox.com/v2/groups/${groupId}/transactions?transactionType=Sale&limit=100&sortOrder=Desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const res = await axios.get(url, {
            headers: { 'Cookie': `.ROBLOSECURITY=${process.env.ROBLOX_COOKIE}` },
            timeout: 15000
        });

        const items = Array.isArray(res.data?.data) ? res.data.data : [];

        // Log 1x per bot nyala: contoh isi transaksi, buat memastikan nama field status refund
        if (!pendingSampleLogged && items.length > 0) {
            pendingSampleLogged = true;
            console.log('[PENDING] Contoh field transaksi Roblox:', JSON.stringify(items[0]).slice(0, 600));
        }

        let reachedOld = false;
        let pendingInThisPage = 0;
        for (const tx of items) {
            const createdTime = new Date(tx.created).getTime();
            if (createdTime && createdTime < cutoff) { reachedOld = true; break; }

            const amount = Number(tx.currency?.amount) || 0;
            if (isRefundedTx(tx)) {
                info.refundedCount += 1;
                info.refundedAmount += amount;
                continue; // dana dikembalikan -> BUKAN pending
            }
            if (tx.isPending === true) {
                info.pending += amount;
                info.pendingCount += 1;
                pendingInThisPage += 1;
            }
        }

        // Transaksi diurutkan dari yang terbaru. Pending selalu ada di bagian paling baru,
        // jadi kalau 2 halaman berturut-turut (200 transaksi) sudah "Dibayar" semua, sisanya pasti juga sudah dibayar.
        pagesWithoutPending = pendingInThisPage > 0 ? 0 : pagesWithoutPending + 1;

        if (reachedOld || pagesWithoutPending >= 2 || !res.data?.nextPageCursor || items.length === 0) break;
        cursor = res.data.nextPageCursor;
        await sleepMs(400); // jeda antar halaman, ramah rate limit
    }
    return info;
}

const pendingErrorLogged = new Set(); // cegah log error yang sama muncul tiap 5 menit

async function refreshPendingCache() {
    if (isPendingScanRunning) return; // jangan dobel kalau scan sebelumnya belum selesai
    isPendingScanRunning = true;
    try {
        for (const [num, grp] of Object.entries(RESTOCK_COMMUNITIES)) {
            try {
                // Lewat ANTREAN akun dummy (prioritas rendah): otomatis mengalah ke pelanggan /cek-eligible & /cek-transaksi
                const info = await rbxRun({ priority: 'low', gapAfter: 1000, run: () => fetchGroupPendingInfo(grp.groupId) });
                pendingCache[num] = { ...info, ok: true };
                if (pendingErrorLogged.delete(num)) console.log(`✅ [PENDING] Community ${num} (${grp.name}) kembali normal.`);
            } catch (e) {
                const status = e.response?.status;
                if (!pendingErrorLogged.has(num)) {
                    pendingErrorLogged.add(num);
                    if (status === 401 || status === 403) {
                        console.error(`❌ [PENDING] Akun dummy tidak punya akses transaksi Community ${num} (${grp.name}). Cek izin "lihat pendapatan/transaksi grup" & cookie.`);
                    } else {
                        console.error(`⚠️ [PENDING] Gagal scan Community ${num} (${grp.name}):`, status || e.message);
                    }
                }
                // Data lama tetap dipakai (ditandai), jangan langsung jadi 0
                pendingCache[num] = pendingCache[num] ? { ...pendingCache[num], ok: false } : { ok: false };
            }
        }
        pendingLastUpdated = new Date();
        schedulePanelStockUpdate();
    } finally {
        isPendingScanRunning = false;
    }
}
// Catatan: markdown heading (#) Discord CUMA render besar kalau ditaruh di description embed,
// TIDAK bekerja di dalam field value. Makanya build via description (bukan addFields) biar tulisan
// amount/countdown bisa besar seperti versi lama, dan gak perlu backtick (`) yang bikin kotak kecil jelek.

function buildRestockPendingEmbed(restock) {
    const countdown = formatCountdown(restock.arrivalTimestamp) || '0d 0h 0m 0s left';
    const formattedAmount = restock.amount >= 1000 ? Math.floor(restock.amount / 1000) + 'K+' : restock.amount.toLocaleString('id-ID');

    // FITUR: stok restock ini sudah habis dipesan lewat Pre-Order (/restock-sold)
    if (restock.soldOut) {
        return new EmbedBuilder()
            .setColor(0xED4245)
            .setTitle('📦 VIBEBLOX RESTOCK — SOLD OUT')
            .setDescription([
                `# ${'<:robux:1497884445494087752>'} ${formattedAmount} Robux`,
                '## 🔴 SOLD OUT (Pre-Order)',
                'Stok restock ini **sudah habis dipesan lewat Pre-Order**. Terima kasih Vibies! 💜',
                '',
                // countdown tetap jalan: penanda kapan Robux masuk & Pre-Order mulai dikirim
                restock.arrivalTimestamp.getTime() > Date.now()
                    ? `## ⏳ ${countdown}`
                    : '## ✅ Robux sudah masuk — pesanan Pre-Order sedang dikirim',
                `-# Pesanan Pre-Order dikirim mulai: ${formatWIB(restock.arrivalTimestamp)}`
            ].join('\n'));
    }

    const description = [
        'Halo Vibies! Robux kita bakal segera restock. Jangan sampai telat!',
        `# ${'<:robux:1497884445494087752>'} ${formattedAmount} Robux`,
        '',
        `## ⏳ ${countdown}`,
        `-# Tepatnya pada: ${formatWIB(restock.arrivalTimestamp)}`,
        '',
        '',
        '🏢 **Lokasi Restock**',
        formatCommunityList(restock.communities)
    ].join('\n');

    return new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('📦 VIBEBLOX RESTOCK INCOMING!')
        .setDescription(description)
}

// Embed status singkat yang dipasang di pesan countdown LAMA begitu waktunya habis.
// Pengumuman lengkapnya dikirim TERPISAH sebagai pesan baru (lihat buildRestockCompletedEmbed),
// supaya @everyone di pesan baru itu benar-benar memicu notifikasi baru buat semua orang.
function buildRestockDoneStatusEmbed(restock) {
    const formattedAmount = restock.amount >= 1000 ? Math.floor(restock.amount / 1000) + 'K+' : restock.amount.toLocaleString('id-ID');
    return new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle('✅ Countdown Selesai')
        .setDescription(`${'<:robux:1497884445494087752>'} **${formattedAmount} Robux** sudah READY! Cek pengumuman terbaru di bawah 👇`)
        .setFooter({ text: 'VibeBlox Auto-Notifier' })
        .setTimestamp();
}

// War Community: stok ready SAAT INI = (saldo − sisa wajib) semua community − invoice Community ready yang masih aktif.
// null kalau ada saldo community yang belum/gagal terbaca (supaya kapasitas War tidak salah).
async function readyStockSnapshot(useCache = false) {
    // useCache: saldo yang sudah tersimpan (diperbarui otomatis tiap 30 dtk) -> tidak menunggu Roblox
    if (!useCache) await refreshPanelFunds();
    if (!panelFunds.at || Date.now() - panelFunds.at > 3 * 60 * 1000) return null;
    let sellable = 0;
    for (const num of Object.keys(RESTOCK_COMMUNITIES)) {
        const v = panelFunds.data[num];
        if (typeof v !== 'number' || panelFunds.failed.has(num)) return null;
        sellable += FX ? FX.sellableFunds(v) : v;
    }
    const inv = await InvoiceTracker.find({}).lean();
    const invoiced = inv.filter(i => !(FX && FX.isPOInvoice(i))).reduce((s, i) => s + (i.amount || 0), 0);
    return { sellable, invoiced, sisa: sellable - invoiced };
}
// Perbarui pesan panel tiket (dipakai War saat menutup tombol Community otomatis)
async function refreshTicketPanel() {
    const config = await TicketConfig.findOne({ configId: 'VIBEBLOX_TICKET' });
    if (!config?.panelChannelId || !config?.panelMessageId) return;
    const channel = await client.channels.fetch(config.panelChannelId).catch(() => null);
    if (!channel) return;
    await channel.messages.edit(config.panelMessageId, await renderTicketPanel());
}

// Kartu "Dana Grup" (desain owner) untuk pengumuman restock: satu baris per community lokasi restock, saldo ASLI.
// Gambar hanya dibuat kalau saldo semua community restock berhasil diambil DAN totalnya sudah >= nominal /restock
// (artinya Robux restock sudah benar-benar masuk). Kalau belum -> null, nanti dicoba lagi (lihat tickRestockImages).
async function buildRestockFundsImage(restock, refresh = true) {
    try {
        if (refresh) await refreshPanelFunds();
        if (!panelFunds.at || Date.now() - panelFunds.at > 3 * 60 * 1000) return null;
        const items = [];
        let total = 0;
        for (const num of restock.communities || []) {
            const key = String(num);
            const val = panelFunds.data[key];
            if (typeof val !== 'number' || panelFunds.failed.has(key) || !RESTOCK_COMMUNITIES[key]) return null;
            items.push({ label: `C${key} · ${RESTOCK_COMMUNITIES[key].name}`, robux: val });
            total += val;
        }
        if (!items.length || total < restock.amount) return null; // Robux restock belum masuk penuh
        return require('./fitur/gambar').danaGrupPng(items);
    } catch (e) {
        console.error('[Restock] Gagal membuat gambar Dana Grup:', e.message);
        return null;
    }
}

// Robux telat masuk: cek ulang tiap kali saldo diperbarui; begitu masuk, gambar ditambahkan ke pengumuman yang sama.
let lastImageCheckFundsAt = 0;
async function tickRestockImages() {
    if (!panelFunds.at || panelFunds.at === lastImageCheckFundsAt) return;
    lastImageCheckFundsAt = panelFunds.at;
    const waiting = await Restock.find({ imagePending: true }).catch(() => []);
    for (const r of waiting) {
        try {
            if (r.imageDeadline && r.imageDeadline.getTime() < Date.now()) {
                await Restock.updateOne({ _id: r._id }, { $set: { imagePending: false } });
                console.log(`[Restock] Saldo restock ${r._id} belum masuk penuh setelah 24 jam — gambar Dana Grup tidak ditambahkan.`);
                continue;
            }
            const png = await buildRestockFundsImage(r, false);
            if (!png) continue;
            const ch = await client.channels.fetch(r.channelId).catch(() => null);
            const msg = ch && r.announceMessageId ? await ch.messages.fetch(r.announceMessageId).catch(() => null) : null;
            if (msg?.embeds?.[0]) {
                await msg.edit({
                    embeds: [EmbedBuilder.from(msg.embeds[0]).setImage('attachment://dana-grup.png')],
                    files: [{ attachment: png, name: 'dana-grup.png' }]
                }).catch(() => {});
            }
            await Restock.updateOne({ _id: r._id }, { $set: { imagePending: false } });
        } catch (e) { console.error('[Restock] Gagal menambahkan gambar Dana Grup:', e.message); }
    }
}

// Channel buka tiket untuk diarahkan di pengumuman restock: ID dari config, atau dicari dari nama "open-ticket"
function findOpenTicketChannelId(guild) {
    const fixed = require('./fitur/config').CHANNEL_OPEN_TICKET;
    if (fixed) return fixed;
    const ch = guild?.channels?.cache?.find?.(c => c.type === 0 && /open[\s_-]*ticket/i.test(c.name || ''));
    return ch ? ch.id : null;
}

function buildRestockCompletedEmbed(restock, guild = null) {
    const formattedAmount = restock.amount >= 1000 ? Math.floor(restock.amount / 1000) + 'K+' : restock.amount.toLocaleString('id-ID');
    const openTicketId = findOpenTicketChannelId(guild);

    const description = [
        'Robux sudah masuk! Langsung merapat ke tiket sebelum diborong yang lain 🚀',
        `# ${'<:robux:1497884445494087752>'} ${formattedAmount} Robux`,
        '',
        '',
        '🏢 **Lokasi Restock**',
        formatCommunityList(restock.communities),
        '',
        `🎫 **Mau order via Community?** Buka tiket di ${openTicketId ? `<#${openTicketId}>` : '**#open-ticket**'}`
    ].join('\n');

    return new EmbedBuilder()
        .setColor(0x57F287)
        .setTitle('✅ RESTOCK SELESAI — STOK READY!')
        .setDescription(description)
        .setFooter({ text: 'VibeBlox Restock Complete' })
        .setTimestamp();
}

// ==================================================
// --- PANEL STOCK: BANGUN HALAMAN (BISA LEBIH DARI 1 PESAN) ---
// ==================================================
// Discord membatasi 1 pesan maks 6000 karakter. Kalau tiket banyak, daftar invoice OTOMATIS
// disambung ke pesan berikutnya (tanpa diringkas), dan Stock Overview selalu di pesan paling bawah.
const PANEL_TITLE = '📊 VibeBlox Stock Tracking Panel';
const PANEL_PAGE_BUDGET = 5500; // batas aman karakter per pesan (maks Discord 6000)
const PANEL_MAX_PAGES = 8;      // maks 8 pesan (±800 tiket) — jauh di atas kebutuhan normal


// --- SALDO GROUP FUNDS: diambil dari Roblox HANYA oleh timer-nya sendiri (tiap 30 detik) ---
// Update panel karena invoice baru / done / cancel cukup pakai saldo tersimpan ini -> 0 request ke Roblox.
const panelFunds = { data: {}, failed: new Set(), at: 0 };
let isFundsRefreshing = false;
async function refreshPanelFunds() {
    if (isFundsRefreshing) return;
    isFundsRefreshing = true;
    try {
        const result = await rbxRun({
            priority: 'high',
            gapAfter: 500,
            run: async () => {
                const out = {};
                for (const [num, grp] of Object.entries(RESTOCK_COMMUNITIES)) {
                    if (rbxIsPaused()) break; // kena rate limit -> berhenti, saldo lama tetap dipakai                    
                    out[num] = await fetchGroupFunds(grp.groupId);
                    await sleep(250);
                }
                return out;
            }
        });
        for (const num of Object.keys(RESTOCK_COMMUNITIES)) {
            if (typeof result[num] === 'number') {
                panelFunds.data[num] = result[num];
                panelFunds.failed.delete(num);
            } else {
                panelFunds.failed.add(num); // gagal -> saldo lama tetap dipakai, ditandai
            }
        }
        panelFunds.at = Date.now();
        if (FX) FX.onFundsUpdated(panelFunds.data); // alarm saldo menipis
        schedulePanelStockUpdate(); // tampilkan saldo terbaru di panel
    } catch (e) {
        console.error('Gagal ambil saldo Group Funds:', e.message);
    } finally {
        isFundsRefreshing = false;
    }
}

async function buildPanelStockPages() {
    const fmt = (n) => Number(n).toLocaleString('id-ID');

    // Saldo Group Funds diambil dari data TERSIMPAN (diperbarui tiap 30 detik oleh refreshPanelFunds),
    // jadi menyusun panel TIDAK PERNAH memanggil API Roblox.
    const fundsPerCommunity = {};
    for (const num of Object.keys(RESTOCK_COMMUNITIES)) {
        fundsPerCommunity[num] = typeof panelFunds.data[num] === 'number' ? panelFunds.data[num] : null;
    }
    
    let totalStock = 0;
    let totalReal = 0; // saldo asli semua community (sebelum dikurangi sisa wajib)
    let anyFundsFailed = false;
    for (const num of Object.keys(RESTOCK_COMMUNITIES)) {
        const funds = fundsPerCommunity[num];
        if (typeof funds === 'number') { totalReal += funds; totalStock += FX ? FX.sellableFunds(funds) : funds; } // stok BISA DIJUAL (saldo - sisa wajib)
        else if (panelFunds.at) anyFundsFailed = true; // (sebelum saldo pertama terambil = masih memuat, bukan gagal)
        if (panelFunds.failed.has(num)) anyFundsFailed = true; // saldo lama karena tarikan terakhir gagal
    }

    // Ambil semua invoice Community yang masih AKTIF (belum done/cancel/dihapus)
    let activeInvoices = [];
    try {
        activeInvoices = await InvoiceTracker.find({}).sort({ createdAt: 1 });
    } catch (e) {
        console.error('Gagal ambil data InvoiceTracker:', e.message);
    }
    // FITUR: invoice di tiket Pre-Order (-po) memakai kuota PO (dari pending), BUKAN stok ready
    const readyInvoices = FX ? activeInvoices.filter(inv => !FX.isPOInvoice(inv)) : activeInvoices;
    const totalInvoiced = readyInvoices.reduce((sum, inv) => sum + inv.amount, 0);
    const sisaStock = (FX ? totalReal : totalStock) - totalInvoiced; // Sisa Stock = Total Stock (saldo asli) − Ter-invoice
    const color = sisaStock < 0 ? 0xED4245 : 0x5865F2;

    // --- Stock Overview ---
    let totalPending = 0;
    let anyPendingFailed = false;
    const communityLines = [];
    for (const [num, grp] of Object.entries(RESTOCK_COMMUNITIES)) {
        const val = fundsPerCommunity[num];
        communityLines.push(FX ? FX.panelCommunityLine(num, grp, val, panelFunds.at) : `🏢 **Community ${num} (${grp.name}):** ${val !== null ? `\`${fmt(val)} Robux\`` : (panelFunds.at ? '⚠️ *Gagal ambil data*' : '*memuat...*')}`);

        const p = pendingCache[num];

        if (!p) {
            communityLines.push('└ ⏳ Pending: *memuat...*');
        } else if (typeof p.pending !== 'number') {
            communityLines.push('└ ⏳ Pending: ⚠️ *gagal ambil data*');
            anyPendingFailed = true;
        } else {
            totalPending += p.pending;
            if (!p.ok) anyPendingFailed = true;
            communityLines.push(`└ ⏳ Pending: \`${fmt(p.pending)} ${FX ? 'R$' : 'Robux'}\`${p.ok ? '' : ' *(data lama)*'}`);
            if (p.refundedCount > 0) {
                const refundAmt = p.refundedAmount > 0 ? ` · ${fmt(p.refundedAmount)} Robux` : '';
                communityLines.push(`└ *↩️ ${p.refundedCount}x dana dikembalikan${refundAmt}*`);
            }
        }
    }

    const summaryLines = [
        ...(FX ? [`🏦 **Total Stock:** \`${fmt(totalReal)} Robux\``] : []),
        `💎 **${FX ? 'Bisa Dijual' : 'Total Stock'}:** \`${fmt(totalStock)} Robux\``,
        `⏳ **Total Pending:** \`${fmt(totalPending)} Robux\``,
        `🧾 **Ter-invoice:** \`${fmt(totalInvoiced)} Robux\` *(${(FX ? readyInvoices : activeInvoices).length} invoice)*`,
        `${sisaStock < 0 ? '🔴' : '🟢'} **Sisa Stock:** \`${fmt(sisaStock)} Robux\``
    ];
    if (sisaStock < 0) {
        summaryLines.push(''); // baris kosong -> peringatan diberi jarak dari ringkasan di atasnya
        summaryLines.push('⚠️ **PERINGATAN: Total invoice sudah MELEBIHI stock!**');
    }
    if (anyFundsFailed || anyPendingFailed) summaryLines.push('*(Sebagian data gagal ditarik, kemungkinan sementara — akan otomatis re-sync)*');
    if (FX) await FX.decoratePanel(summaryLines); // kuota Pre-Order (dari pending) + estimasi masuk (dari /restock)
    if (FX) {
        // catatan dibuat 1 baris kecil supaya panel tidak penuh di HP
        summaryLines.push(`-# Bisa dijual = saldo − 1.000 · ⚠️ saldo < 2.000${pendingLastUpdated ? ` · pending <t:${Math.floor(pendingLastUpdated.getTime() / 1000)}:R>` : ''}`);
    } else if (pendingLastUpdated) {
        summaryLines.push(`*Pending dicek tiap 5 menit · terakhir <t:${Math.floor(pendingLastUpdated.getTime() / 1000)}:R> · refund = ${PENDING_LOOKBACK_DAYS} hari terakhir*`);
    }

    const overviewFields = [];
    const fullOverview = `${communityLines.join('\n')}\n\n${summaryLines.join('\n')}`;
    if (fullOverview.length <= 1024) {
        overviewFields.push({ name: '📦 Stock Overview', value: fullOverview, inline: false });
    } else {
        overviewFields.push({ name: '📦 Stock Overview', value: communityLines.join('\n').slice(0, 1024), inline: false });
        overviewFields.push({ name: '\u200b', value: summaryLines.join('\n').slice(0, 1024), inline: false });
    }
    const overviewSize = overviewFields.reduce((s, f) => s + f.name.length + f.value.length, 0);

    // --- Daftar invoice per tiket (format lengkap, SEMUA tiket ditampilkan) ---
    const grouped = {};
    for (const inv of activeInvoices) {
        if (!grouped[inv.channelId]) grouped[inv.channelId] = { channelName: inv.channelName, total: 0, count: 0 };
        grouped[inv.channelId].total += inv.amount;
        grouped[inv.channelId].count += 1;
    }
    const groupedArr = Object.values(grouped);
    const listHeader = `🎫 Invoice Aktif per Ticket (${groupedArr.length} tiket)`;

    const lines = groupedArr.map((g, i) => `${i + 1}. **${g.channelName}** — \`${fmt(g.total)} Robux\` — ${g.count} invoice`);

    // Potong jadi blok maks ±1000 karakter (batas 1 field = 1024)
    const chunks = [];
    let chunk = '';
    for (const line of lines) {
        if (chunk && chunk.length + 1 + line.length > 1000) { chunks.push(chunk); chunk = line; }
        else chunk = chunk ? `${chunk}\n${line}` : line;
    }
    if (chunk) chunks.push(chunk);
    if (chunks.length === 0) chunks.push('*Belum ada invoice Community yang aktif saat ini.*');

    // Susun blok ke dalam halaman (1 halaman = 1 pesan Discord)
    const packPages = (listChunks) => {
        const pages = [];
        let fields = [];
        let size = PANEL_TITLE.length;
        listChunks.forEach((value, idx) => {
            const isPageStart = fields.length === 0;
            let name = idx === 0 ? listHeader : (isPageStart ? '🎫 Invoice Aktif (lanjutan)' : '\u200b');
            if (fields.length && (size + name.length + value.length > PANEL_PAGE_BUDGET || fields.length >= 24)) {
                pages.push(fields);
                fields = [];
                size = 0;
                name = '🎫 Invoice Aktif (lanjutan)';
            }
            fields.push({ name, value, inline: false });
            size += name.length + value.length;
        });
        // Stock Overview ikut di halaman terakhir kalau muat, kalau tidak -> pesan sendiri
        if (fields.length && size + overviewSize <= PANEL_PAGE_BUDGET && fields.length + overviewFields.length <= 25) {
            fields.push(...overviewFields);
            pages.push(fields);
        } else {
            if (fields.length) pages.push(fields);
            pages.push([...overviewFields]);
        }
        return pages;
    };

    let pages = packPages(chunks);
    if (pages.length > PANEL_MAX_PAGES) {
        // Sangat jarang (ratusan tiket). Potong dari belakang sampai muat, sisanya diberi keterangan.
        let keep = chunks.length;
        while (keep > 1 && pages.length > PANEL_MAX_PAGES) {
            keep--;
            const shownLines = chunks.slice(0, keep).join('\n').split('\n').length;
            const note = `*…dan ${groupedArr.length - shownLines} tiket lainnya (total tetap dihitung di Stock Overview)*`;
            pages = packPages([...chunks.slice(0, keep), note]);
        }
    }

    return pages.map((fields, idx) => {
        const embed = new EmbedBuilder().setColor(color).addFields(fields);
        if (idx === 0) embed.setTitle(PANEL_TITLE);
        if (idx === pages.length - 1 && !FX) embed.setTimestamp(); // (fitur: jam update cukup di baris catatan, supaya bawah panel tidak penuh)
        return embed;
    });
}

// Update pesan panel yang tersimpan di DB. Self-healing: kalau channel/pesan sudah tidak ada, DB dibersihkan.
// Kode error Discord: 10003 = Unknown Channel, 10008 = Unknown Message (benar-benar sudah dihapus).
let isPanelUpdating = false;
let panelUpdateQueued = false;
async function updatePanelStockMessage() {
    // Cegah 2 update jalan bersamaan (interval 20 detik + update dari invoice) -> hasil lama bisa menimpa yang baru
    if (isPanelUpdating) { panelUpdateQueued = true; return; }
    isPanelUpdating = true;
    try {
        let panel;
        try {
            panel = await PanelStock.findOne();
        } catch (e) {
            console.error('Gagal ambil data PanelStock:', e.message);
            return;
        }
        if (!panel) return;

        try {
            let fetchError = null;
            const channel = await client.channels.fetch(panel.channelId).catch(err => { fetchError = err; return null; });
            if (!channel) {
                // Hapus dari DB HANYA kalau channel memang sudah tidak ada, bukan karena gangguan sementara
                if (fetchError?.code === 10003) await PanelStock.deleteOne({ _id: panel._id });
                return;
            }
            const msg = await channel.messages.fetch(panel.messageId).catch(err => { fetchError = err; return null; });
            if (!msg) {
                if (fetchError?.code === 10008) {
                    // Pesan utama dihapus -> bersihkan juga pesan lanjutannya
                    for (const id of (panel.extraMessageIds || [])) await channel.messages.delete(id).catch(() => {});
                    await PanelStock.deleteOne({ _id: panel._id });
                }
                return;
            }

            const pages = await buildPanelStockPages();
            await msg.edit({ embeds: [pages[0]] });

            // Pesan lanjutan (dibuat/diedit/dihapus otomatis sesuai jumlah halaman).
            // ID pesan SELALU disimpan (di blok finally) walau Discord error di tengah jalan,
            // supaya tidak ada pesan "yatim" yang tidak terupdate / dobel.
            const oldIds = [...(panel.extraMessageIds || [])];
            const newIds = [];
            let consumed = 0; // jumlah ID lama yang sudah diproses
            try {
                for (let i = 1; i < pages.length; i++) {
                    if (consumed < oldIds.length) {
                        const existingId = oldIds[consumed];
                        try {
                            await channel.messages.edit(existingId, { embeds: [pages[i]] });
                            newIds.push(existingId);
                            consumed++;
                            continue;
                        } catch (err) {
                            if (err?.code !== 10008) throw err; // gangguan sementara -> coba lagi di update berikutnya
                            // Pesan lanjutan ini dihapus manual -> hapus juga yang di bawahnya supaya urutan tetap benar
                            for (const id of oldIds.slice(consumed + 1)) await channel.messages.delete(id).catch(() => {});
                            consumed = oldIds.length;
                        }
                    }
                    const sent = await channel.send({ embeds: [pages[i]] });
                    newIds.push(sent.id);
                }
                // Halaman berkurang (banyak tiket selesai) -> hapus pesan lanjutan yang tidak terpakai
                while (consumed < oldIds.length) {
                    try {
                        await channel.messages.delete(oldIds[consumed]);
                    } catch (err) {
                        if (err?.code !== 10008) throw err; // gagal sementara -> dicoba lagi di update berikutnya
                    }
                    consumed++;
                }
            } finally {
                const finalIds = [...newIds, ...oldIds.slice(consumed)];
                if ((panel.extraMessageIds || []).join(',') !== finalIds.join(',')) {
                    panel.extraMessageIds = finalIds;
                    await panel.save().catch(e => console.error('Gagal simpan pesan lanjutan panel:', e.message));
                }
            }
        } catch (e) {
            console.error('Gagal update Panel Stock:', e.message);
        }
    } finally {
        isPanelUpdating = false;
        if (panelUpdateQueued) {
            panelUpdateQueued = false;
            schedulePanelStockUpdate(); // ada permintaan update selama proses tadi -> jalankan sekali lagi
        }
    }
}
// Debounce — supaya kalau beberapa invoice berubah beruntun dalam waktu singkat,
// panel tidak di-edit berkali-kali (hemat rate limit Discord & CPU).
let panelStockTimeout = null;
// Paling sering 1x tiap 5 detik (VPS lambat + saat war banyak perubahan sekaligus -> digabung jadi 1 update)
function schedulePanelStockUpdate() {
    if (panelStockTimeout) return;
    panelStockTimeout = setTimeout(() => {
        panelStockTimeout = null;
        updatePanelStockMessage();
    }, 5000);
}

// Loop utama: jalan tiap 15 detik, urus SEMUA restock aktif dari database.
// Karena sumber kebenarannya adalah arrivalTimestamp absolut di DB (bukan setTimeout in-memory),
// ini otomatis "nyambung" lagi dengan benar walau bot sempat mati/restart.
let isTickRunning = false; // cegah tickRestocks() jalan bertumpuk kalau eksekusi sebelumnya belum selesai

async function tickRestocks() {
    if (isTickRunning) return; // masih ada proses tick sebelumnya yang jalan -> skip, jangan numpuk
    isTickRunning = true;

    try {
        let activeRestocks;
        try {
            activeRestocks = await Restock.find({ status: 'pending' });
        } catch (e) {
            console.error('Gagal ambil data restock aktif:', e.message);
            return;
        }

        for (const restock of activeRestocks) {
            try {
                const channel = await client.channels.fetch(restock.channelId).catch(() => null);
                if (!channel) {
                    await Restock.deleteOne({ _id: restock._id }); // channel sudah tidak ada
                    continue;
                }
                const msg = await channel.messages.fetch(restock.messageId).catch(() => null);
                if (!msg) {
                    // Pesan sudah dihapus manual (dan event messageDelete terlewat, misal bot sempat offline) -> bersihkan DB
                    await Restock.deleteOne({ _id: restock._id });
                    continue;
                }

                const remaining = restock.arrivalTimestamp.getTime() - Date.now();

                if (remaining > 0) {
                    // Masih menghitung mundur -> update embed
                    await msg.edit({ embeds: [buildRestockPendingEmbed(restock)] }).catch(() => {});
                } else {
                    // KLAIM SECARA ATOMIK dulu SEBELUM kirim pengumuman apapun.
                    // Filter mengecek DUA hal sekaligus (status DAN announcementSent) supaya "tertutup rapat" —
                    // begitu salah satu proses berhasil klaim, filter ini otomatis gak akan pernah match lagi
                    // buat proses manapun lainnya, walau ada banyak proses/tick yang jalan bersamaan atau
                    // status sempat direset manual di DB. MongoDB menjamin operasi ini atomik, jadi walau
                    // 100 proses coba klaim di waktu yang sama persis, cuma SATU yang bisa menang.
                    const claimed = await Restock.findOneAndUpdate(
                        { _id: restock._id, status: 'pending', announcementSent: { $ne: true } },
                        { $set: { status: 'completed', announcementSent: true } }
                    );
                    if (!claimed) {
                        // Ini bukti kalau proteksinya BEKERJA: ada percobaan kirim kedua/ketiga yang berhasil dicegah.
                        console.log(`[Restock] Skip restock ${restock._id} — sudah pernah diumumkan sebelumnya, mencegah duplikat.`);
                        continue;
                    }

                    // FITUR: stok sudah habis oleh Pre-Order -> JANGAN umumkan "stok ready" ke @everyone
                    if (restock.soldOut) {
                        await msg.edit({ content: null, embeds: [buildRestockPendingEmbed(restock)], components: [] }).catch(() => {});
                        console.log(`[Restock] Restock ${restock._id} masuk (SOLD OUT oleh Pre-Order) — pengumuman @everyone dilewati.`);
                        continue;
                    }

                    // Pesan countdown LAMA cukup diubah jadi status singkat "Countdown Selesai"
                    // (content @everyone lama dihapus, gak perlu lagi karena udah kepakai pas awal post)
                    await msg.edit({
                        content: null,
                        embeds: [buildRestockDoneStatusEmbed(restock)]
                    }).catch(() => {});

                    // Pengumuman lengkapnya dikirim sebagai PESAN BARU + @everyone,
                    // biar semua orang beneran dapat notifikasi baru kalau stok udah ready
                    const finishedEmbed = await buildRestockCompletedEmbed(restock, channel.guild);
                    // Gambar kartu "Dana Grup" dari saldo ASLI community restock (diambil dari Roblox saat ini juga).
                    // Kalau saldo gagal diambil -> pengumuman tetap dikirim seperti biasa, tanpa gambar.
                    const fundsImage = await buildRestockFundsImage(restock);
                    if (fundsImage) finishedEmbed.setImage('attachment://dana-grup.png');
                    const announced = await channel.send({
                        content: '@everyone',
                        embeds: [finishedEmbed],
                        files: fundsImage ? [{ attachment: fundsImage, name: 'dana-grup.png' }] : [],
                        allowedMentions: { parse: ['everyone'] }
                    }).catch(() => null);
                    if (announced && !fundsImage) {
                        // Robux belum masuk penuh ke grup -> gambar ditambahkan otomatis begitu saldonya masuk
                        await Restock.updateOne({ _id: restock._id }, { $set: { announceMessageId: announced.id, imagePending: true, imageDeadline: new Date(Date.now() + 24 * 60 * 60 * 1000) } }).catch(() => {});
                    }

                    console.log(`[Restock] Pengumuman restock ${restock._id} berhasil dikirim (1x).`);
                }
            } catch (e) {
                console.error(`Gagal update restock ${restock._id}:`, e.message);
            }
        }
        await tickRestockImages().catch(() => {});
    } finally {
        isTickRunning = false;
    }
}

// --- TAMBAHAN CACHE & COOLDOWN ---
const userCooldowns = new Map();
const eligibilityCache = new Map();

// --- RESTOCK & PANEL STOCK: bersihkan data DB kalau pesan terkait dihapus manual ---
// (Ini pembersih CEPAT; tickRestocks()/updatePanelStockMessage() di atas juga punya fallback
// kalau event ini terlewat, misal bot sempat offline)
client.on('messageDelete', async (message) => {
    try {
        if (!message?.id) return;
        await Restock.deleteOne({ messageId: message.id });

        const removedInvoice = await InvoiceTracker.deleteOne({ messageId: message.id });
        if (removedInvoice.deletedCount > 0) schedulePanelStockUpdate();

        await TicketVouch.deleteOne({ messageId: message.id });
        if (FX) await FX.onMessageDelete(message.id);
    } catch (e) {
        // Diamkan saja — ini cuma pembersihan, tidak kritikal kalau sesekali gagal
    }
});

// --- PANEL STOCK: kalau channel tiket dihapus MANUAL (bukan lewat tombol close),
// pastikan invoice yang nyangkut di situ tetap ikut lepas dari tracking ---
// --- AUTO GESER ANTRIAN: kalau channel tiket DIPINDAH MANUAL keluar/masuk kategori tiket,
// slot jadi berubah -> rapikan antrian juga ---
client.on('channelUpdate', async (oldChannel, newChannel) => {
    try {
        if (!newChannel?.guild || oldChannel.parentId === newChannel.parentId) return;
        if (TICKET_CATEGORY_IDS.includes(oldChannel.parentId) || TICKET_CATEGORY_IDS.includes(newChannel.parentId)) {
            scheduleTicketRebalance(newChannel.guild);
        }
    } catch (e) {
        // Diamkan saja — tidak kritikal
    }
});

// --- PANEL STOCK: kalau channel tiket dihapus MANUAL (bukan lewat tombol close),
// pastikan invoice yang nyangkut di situ tetap ikut lepas dari tracking ---
client.on('channelDelete', async (channel) => {
    try {
        if (!channel?.id) return;

        // --- AUTO GESER ANTRIAN: ada channel tiket hilang -> slot kosong -> naikkan antrian ---
        closingTicketChannels.delete(channel.id);
        if (channel.guild && TICKET_CATEGORY_IDS.includes(channel.parentId)) {
            await Ticket.deleteOne({ channelId: channel.id }).catch(() => {}); // kalau dihapus manual
            scheduleTicketRebalance(channel.guild);
        }

        const removed = await InvoiceTracker.deleteMany({ channelId: channel.id });
        if (removed.deletedCount > 0) schedulePanelStockUpdate();

        await TicketVouch.deleteOne({ channelId: channel.id });
        if (FX) await FX.onChannelDelete(channel);
    } catch (e) {
        // Diamkan saja — pembersihan, tidak kritikal
    }
});

// Fungsi Render Panel Ticket
async function renderTicketPanel(channel) {
    let config = await TicketConfig.findOne({ configId: 'VIBEBLOX_TICKET' });
    if (!config) config = new TicketConfig();

    // Trik Garis Panjang agar Embed memiliki lebar (width) yang konsisten di PC, Tablet & Mobile
    const separator = '──────────────────────────────────────────';

    const embedTicket = new EmbedBuilder()
        .setColor(0x4F4580)
        .setTitle('🎫 VIBEBLOX - Ticket Order')
        .setThumbnail('https://cdn.discordapp.com/attachments/1500317839507062897/1515115963928940706/iconbot.png')
        .setDescription(`Silakan pilih kategori tiket dengan memencet tombol di bawah.👇\n`)
        // MENGGUNAKAN ADDFIELDS AGAR SPASI RAPIH DAN TIDAK MELEBAR
        .addFields(
            { name: '💎 Robux Community', value: 'Top up robux cepat melalui sistem Payout Community.', inline: false },
            { name: '🏷️ Robux Send Plus', value: 'Robux masuk secara instant tanpa pending via Roblox Plus.', inline: false },
            { name: '🛟 Support Ticket', value: 'Untuk bertanya atau minta bantuan admin (kendala pesanan, info, dll).', inline: false },
            { name: '💰 Robux Gamepass', value: 'Sistem After Tax (Terima Bersih). Robux cair setelah 5 Hari.', inline: false },
            { name: '🎁 Gift In-Game', value: 'Gift semua item atau gamepass di semua map Roblox.', inline: false },
            { name: '👑 Limited Item', value: 'Pembelian item Limited Roblox.', inline: false },
            { name: '💼 Middleman', value: 'Jasa perantara (Rekber) aman untuk segala transaksi.', inline: false }
        )
        .setImage('https://cdn.discordapp.com/attachments/1500317839507062897/1521628896938819805/server_banner.png?ex=6a4586d7&is=6a443557&hm=77ec74c8c32de11eae99a2b8baf14fc2b02da44c73b7581f36e478b0ff04be20&')
        .setFooter({ text: 'Made by VibeBlox' });

    // Array tombol dinamis
    const allButtons = [
        { id: 'community', label: '💎 Robux Community' },
        { id: 'robux_plus', label: '🏷️ Robux Send' },
        { id: 'support', label: '🛟 Support Ticket' },
        { id: 'gamepass', label: '💰 Robux Gamepass' },
        { id: 'gig', label: '🎁 Gift In-Game' },
        { id: 'limited', label: '👑 Limited Item' },
        { id: 'mm', label: '💼 Middleman' }
    ];

    // Pisahkan tombol enable dan disable untuk disorting (Kiri Aktif, Kanan Mati)
    const enabledButtons = [];
    const disabledButtons = [];

    for (const b of allButtons) {
        const isEnabled = config.buttonStates.get(b.id) !== false; // Default true

        // Set Warna Dinamis: Hijau (Success) jika Aktif, Merah (Danger) jika Mati
        const btn = new ButtonBuilder()
            .setCustomId(`tc_${b.id}`)
            .setLabel(FX ? FX.panelLabel(b.id, b.label, config) : b.label)
            .setStyle(isEnabled ? ButtonStyle.Success : ButtonStyle.Primary)
            .setDisabled(!isEnabled);

        if (isEnabled) {
            enabledButtons.push(btn);
        } else {
            disabledButtons.push(btn);
        }
    }

    const sortedButtons = [...enabledButtons, ...disabledButtons];
    const components = [];
    
    // Memecah menjadi max 5 tombol per baris (Aturan batas Discord)
    for (let i = 0; i < sortedButtons.length; i += 5) {
        components.push(new ActionRowBuilder().addComponents(sortedButtons.slice(i, i + 5)));
    }
    if (FX) components.push(...FX.extraPanelRows(config)); // tombol "Ingatkan saya" saat Community ditutup

    return { embeds: [embedTicket], components };
}

client.on('interactionCreate', async (interaction) => {
    if (FX?.owns(interaction)) return; // command/tombol fitur baru ditangani di fitur/index.js
    if (dbDownGuard(interaction)) return; // database putus -> jawab langsung, tidak "thinking" lama
// =========================================================================
    // === TICKET SYSTEM - AI OPTIMIZED FOR ALWAYSDATA ===
    // =========================================================================

    // Fungsi Render Panel Ticket
    // (renderTicketPanel dipindah ke luar listener supaya bisa dipakai fitur War — isinya sama persis)

// --- SLASH COMMAND: /ticket ---
    if (interaction.isChatInputCommand() && interaction.commandName === 'ticket') {
        if (!interaction.member.permissions.has('Administrator')) {
            return interaction.reply({ content: '❌ Hanya admin yang dapat membuat panel tiket.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const panelData = await renderTicketPanel();
        
        // Simpan output kiriman bot ke dalam variabel sentPanel
        const sentPanel = await interaction.channel.send(panelData);

        // Catat ID ke Database agar bisa Real-Time Update
        let config = await TicketConfig.findOne({ configId: 'VIBEBLOX_TICKET' });
        if (!config) config = new TicketConfig();
        
        config.panelChannelId = interaction.channel.id;
        config.panelMessageId = sentPanel.id;
        await config.save();

        return interaction.editReply('✅ Panel tiket berhasil dikirim dan disinkronisasi!');
    }

// --- SLASH COMMAND: /buttonticket ---
    if (interaction.isChatInputCommand() && interaction.commandName === 'buttonticket') {
        const allowedRolesBtn = ['1489612423521374309', '1489612221544665231'];
        if (!interaction.member.roles.cache.some(r => allowedRolesBtn.includes(r.id))) {
            return interaction.reply({ content: '❌ Akses ditolak.', flags: MessageFlags.Ephemeral });
        }
        
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const tipe = interaction.options.getString('tipe');
        const rawStatus = interaction.options.getString('status');

        let config = await TicketConfig.findOne({ configId: 'VIBEBLOX_TICKET' });
        if (!config) config = new TicketConfig();

        // Community punya mode Normal / Ketat (War) / Pre-Order (lihat fitur/eligible.js)
        const applied = FX ? FX.applyButtonTicket(config, tipe, rawStatus) : { status: rawStatus === 'enable' };
        if (applied.error) return interaction.editReply(applied.error);
        // War Community: catat stok awal saat mulai (ditolak kalau saldo belum terbaca), selesai saat pindah mode
        const warRes = FX ? await FX.warOnButtonTicket(tipe, rawStatus) : {};
        if (warRes?.error) return interaction.editReply(warRes.error);
        const status = applied.status;
        
        // Update status di database
        config.buttonStates.set(tipe, status);
        await config.save();
        if (FX) FX.afterButtonTicket(tipe, applied, config.panelChannelId);

        let updateMsg = '';

        // REAL-TIME UPDATE LOGIC
        if (config.panelChannelId && config.panelMessageId) {
            try {
                // Fetch channel dan pesan langsung menggunakan ID (Aman & Ringan)
                const channel = await client.channels.fetch(config.panelChannelId);
                if (channel) {
                    const panelMsg = await channel.messages.fetch(config.panelMessageId);
                    if (panelMsg) {
                        const panelData = await renderTicketPanel();
                        await panelMsg.edit(panelData);
                        updateMsg = `✅ Button **${tipe}** berhasil di-${applied.modeLabel ? `set ke mode **${applied.modeLabel}**` : (status ? 'Enable' : 'Disable')} dan Panel ter-update realtime!`;
                    }
                }
            } catch (e) {
                console.error("Gagal update panel tiket realtime:", e.message);
                updateMsg = `✅ Button **${tipe}** di-${status ? 'Enable' : 'Disable'} (Data tersimpan, tapi pesan panel lama sudah terhapus di Discord. Silakan gunakan /ticket ulang).`;
            }
        } else {
            updateMsg = `✅ Button **${tipe}** di-${status ? 'Enable' : 'Disable'} (Belum ada panel tiket aktif yang didaftarkan. Silakan jalankan /ticket).`;
        }

        return interaction.editReply(updateMsg + (warRes?.info || ''));
    }

    // --- BUTTON PANEL TICKET -> MODAL ---
    if (interaction.isButton() && interaction.customId.startsWith('tc_')) {
        const type = interaction.customId.replace('tc_', '');
        
        const modal = new ModalBuilder().setCustomId(`tm_${type}`).setTitle('Formulir Pemesanan');

        const userRoblox = new TextInputBuilder().setCustomId('user_roblox').setLabel('Username Roblox').setStyle(TextInputStyle.Short).setRequired(true);
        const jmlRobux = new TextInputBuilder().setCustomId('jml_robux').setLabel('Jumlah Robux (Contoh: 1000)').setStyle(TextInputStyle.Short).setRequired(true);

        if (['community', 'robux_plus', 'vilog'].includes(type)) {
            modal.addComponents(new ActionRowBuilder().addComponents(userRoblox), new ActionRowBuilder().addComponents(jmlRobux));
        } else if (type === 'support') {
            modal.setTitle('Support Ticket');
            const keperluan = new TextInputBuilder().setCustomId('keperluan').setLabel('Keperluan / pertanyaan').setStyle(TextInputStyle.Paragraph).setMaxLength(1000).setRequired(true);
            modal.addComponents(new ActionRowBuilder().addComponents(userRoblox), new ActionRowBuilder().addComponents(keperluan));
        } else if (type === 'gamepass') {
            modal.addComponents(new ActionRowBuilder().addComponents(jmlRobux));
        } else if (type === 'gig') {
            const namaMap = new TextInputBuilder().setCustomId('nama_map').setLabel('Nama Map').setStyle(TextInputStyle.Short).setRequired(true);
            const namaItem = new TextInputBuilder().setCustomId('nama_item').setLabel('Nama Item').setStyle(TextInputStyle.Short).setRequired(true);
            modal.addComponents(new ActionRowBuilder().addComponents(userRoblox), new ActionRowBuilder().addComponents(namaMap), new ActionRowBuilder().addComponents(namaItem), new ActionRowBuilder().addComponents(jmlRobux));
        } else if (type === 'limited') {
            const namaLimited = new TextInputBuilder().setCustomId('nama_limited').setLabel('Nama Limited Item').setStyle(TextInputStyle.Short).setRequired(true);
            const tumbal = new TextInputBuilder().setCustomId('tumbal').setLabel('Sudah ada item tumbal? (Sudah/Belum)').setStyle(TextInputStyle.Short).setRequired(true);
            modal.addComponents(new ActionRowBuilder().addComponents(userRoblox), new ActionRowBuilder().addComponents(namaLimited), new ActionRowBuilder().addComponents(tumbal));
        } else if (type === 'mm') {
            const mmPembeli = new TextInputBuilder().setCustomId('mm_pembeli').setLabel('Username Discord Pembeli (Cth: axel123)').setStyle(TextInputStyle.Short).setRequired(true);
            const mmPenjual = new TextInputBuilder().setCustomId('mm_penjual').setLabel('Username Discord Penjual (Cth: axel321)').setStyle(TextInputStyle.Short).setRequired(true);
            const mmUang = new TextInputBuilder().setCustomId('mm_uang').setLabel('Jumlah Transaksi (Rp / Robux)').setStyle(TextInputStyle.Short).setRequired(true);
            modal.addComponents(new ActionRowBuilder().addComponents(mmPembeli), new ActionRowBuilder().addComponents(mmPenjual), new ActionRowBuilder().addComponents(mmUang));
        }

        // Tampilkan modal SECARA INSTAN agar tidak Interaction Failed
        // Tampilkan modal SECARA INSTAN agar tidak Interaction Failed
        try {
            return await interaction.showModal(modal);
        } catch (err) {
            console.error('Gagal menampilkan modal:', err);
        }
    }

   // --- SUBMIT MODAL -> CREATE TICKET CHANNEL ---
    if (interaction.isModalSubmit() && interaction.customId.startsWith('tm_')) {
        // Balas aman dulu. Kalau sudah lewat 3 detik (VPS sangat lambat), Discord menolak -> berhenti dengan tenang
        // (pembeli melihat "interaction failed" & bisa kirim form lagi; tidak ada tiket setengah jadi)
        try { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); }
        catch (e) { console.error('[TIKET] Form terlambat dijawab (>3 dtk), dilewati:', e.code || e.message); if (FX) FX.health.lateReply(); return; }
        
        const type = interaction.customId.replace('tm_', '');

        // --- FITUR: mode Community (War: tolak cepat kalau stok habis), 1 username = 1 tiket Community. Cek eligible di DALAM tiket ---
        const fxGate = FX ? await FX.beforeTicket(interaction, type) : {};
        if (fxGate?.block) {
            if (FX) FX.ticketBlocked();
            return interaction.editReply({ content: fxGate.block });
        }

        // =====================================================================
        // === VALIDASI PINTAR MIDDLEMAN (SEBELUM MEMBUAT TIKET) ===
        // =====================================================================
        let foundPembeli = null;
        let foundPenjual = null;
        let qPembeli = '';
        let qPenjual = '';
        let mmUang = '';

        if (type === 'mm') {
            qPembeli = interaction.fields.getTextInputValue('mm_pembeli').trim();
            qPenjual = interaction.fields.getTextInputValue('mm_penjual').trim();
            mmUang = interaction.fields.getTextInputValue('mm_uang');

           // Fungsi pencarian Hybrid (ID/Ping -> Exact Username -> Exact Display Name -> Tebakan Discord)
            const findMember = async (query) => {
                const q = query.trim().toLowerCase();
                
                // 1. Ekstrak angka jika input berupa ID atau Ping (<@123456>)
                const extractedId = query.replace(/[^\d]/g, ''); 
                if (extractedId.length >= 17 && extractedId.length <= 19) {
                    const member = await interaction.guild.members.fetch(extractedId).catch(() => null);
                    if (member) return member;
                }

                // 2. Jika input berupa teks biasa, lakukan pencarian pintar
                try {
                    // Tarik maksimal 5 member yang mirip (sangat ringan untuk server)
                    const searchResults = await interaction.guild.members.fetch({ query: query, limit: 5 });
                    if (searchResults.size === 0) return null;

                    // Prioritas A: Cocokkan dengan Username asli (Unik, tidak ada spasi)
                    let exactUsername = searchResults.find(m => m.user.username.toLowerCase() === q);
                    if (exactUsername) return exactUsername;

                    // Prioritas B: Cocokkan dengan Display Name
                    let exactDisplayName = searchResults.find(m => m.displayName.toLowerCase() === q);
                    if (exactDisplayName) return exactDisplayName;

                    // Prioritas C: Jika pelanggan typo sedikit, ambil hasil tebakan teratas dari Discord
                    return searchResults.first();
                } catch (e) {
                    return null;
                }
            };

            // Cari kedua user di server (dibungkus try/catch agar TIDAK CRASH seluruh bot
            // kalau Discord API gagal/timeout, misalnya karena Server Members Intent belum aktif)
            try {
                foundPembeli = await findMember(qPembeli);
                foundPenjual = await findMember(qPenjual);
            } catch (err) {
                console.error('Gagal mencari member untuk tiket MM:', err);
                return interaction.editReply({ content: '❌ Gagal memvalidasi Pembeli/Penjual (error saat mencari member di server). Coba lagi atau gunakan User ID Discord.' });
            }

            // Jika salah satu atau keduanya TIDAK DITEMUKAN, batalkan pembuatan tiket!
            if (!foundPembeli || !foundPenjual) {
                let errorMsg = '❌ **Pembuatan Tiket Middleman Dibatalkan!**\n';
                if (!foundPembeli) errorMsg += `- User Pembeli (\`${qPembeli}\`) tidak ditemukan di server.\n`;
                if (!foundPenjual) errorMsg += `- User Penjual (\`${qPenjual}\`) tidak ditemukan di server.\n`;
                errorMsg += '\n💡 *Tips: Masukkan Username asli (bukan Display Name) atau gunakan **User ID Discord** (angka) agar 100% akurat.*';
                
                return interaction.editReply({ content: errorMsg });
            }
        }
        // =====================================================================

        // --- KATEGORI TICKET: dipilih di dalam kunci antrian (lihat withTicketLock di bawah) ---

        const roleOwner = '1489612423521374309';
        const roleHandler = '1489612221544665231';
        const rolePartner = '1519076541055897670';

        // Sistem Antrean Otomatis & Cepat (Atomic Update)
        const config = await TicketConfig.findOneAndUpdate(
            { configId: 'VIBEBLOX_TICKET' },
            { $inc: { ticketCounter: 1 } },
            { returnDocument: 'after', upsert: true }
        );

        const channelPrefixes = {
            'community': 'community',
            'robux_plus': 'visend',
            'support': 'support',
            'vilog': 'vilog',
            'gamepass': 'gamepass',
            'gig': 'gig',
            'limited': 'limited',
            'mm': 'mm'
        };
        const baseChannelName = `${channelPrefixes[type] || 'ticket'}-${config.ticketCounter}`;
        const channelName = FX ? FX.channelNameFor(type, baseChannelName, fxGate) : baseChannelName; // mode Pre-Order -> langsung "-po"

        try {
            // Setup Permission
            const permissionOverwrites = [
                { id: interaction.guild.id, deny: ['ViewChannel'] }, // @everyone hide
                { id: interaction.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
                { id: roleOwner, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
                { id: roleHandler, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
                { id: rolePartner, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] }
            ];

            // Masukkan User Middleman (Karena sudah divalidasi, pasti berhasil masuk)
            let mmPings = '';
            if (type === 'mm') {
                permissionOverwrites.push({ id: foundPembeli.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });
                permissionOverwrites.push({ id: foundPenjual.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });
                mmPings += `<@${foundPembeli.id}> <@${foundPenjual.id}>`;
            }

            // Buat Channel + Simpan DB — KEDUANYA DI DALAM KUNCI ANTRIAN,
            // supaya proses auto-geser tidak pernah melihat channel baru yang belum tercatat di DB
            // Info antrean (supaya tidak cuma "thinking..." saat war / ramai)
            // War: tolak SEKARANG kalau yang sudah antre sudah cukup menghabiskan stok (jangan beri harapan palsu)
            const warFull = FX ? await FX.warAdmit(interaction, type, fxGate) : null;
            if (warFull) {
                if (FX) FX.ticketBlocked();
                return interaction.editReply({ content: warFull });
            }
            let queueNote = null;
            if (ticketLockWaiting >= 1) {
                queueNote = interaction.editReply({ content: `⏳ Kamu di **antrean ke-${ticketLockWaiting + 1}**, tiket sedang dibuat sesuai urutan form masuk. Jangan kirim form ulang ya…` }).catch(() => {});
            }
            const ticketChannel = await withTicketLock(async () => { try {
                if (interaction.__warRejected) return { fxBlock: null, alreadyReplied: true }; // sudah ditolak saat antre (stok habis)
                if (FX) FX.warStartTurn(interaction); // giliran tiba: tidak ikut ditolak serentak lagi
                // Tombol Community sudah ditutup (/buttonticket Disable / War penuh) saat giliran tiba -> tidak dibuatkan tiket
                const fxClosed = FX ? FX.closedInLock(interaction, type) : null;
                if (fxClosed) return { fxBlock: fxClosed };
                // Cek ulang DI DALAM kunci: 2 form dengan username sama yang masuk bersamaan tidak bisa lolos dua-duanya
                const fxTaken = FX ? await FX.inLockCheck(interaction, type, fxGate) : null;
                if (fxTaken) return { fxBlock: fxTaken };

                // Buat channel. Discord sesekali menolak/timeout saat ramai -> coba lagi (kategori penuh -> kategori berikutnya)
                let newChannel = null;
                const fullCats = new Set();
                for (let attempt = 1; !newChannel; attempt++) {
                    const activeCategoryId = await pickTicketCategory(interaction.guild, fullCats);
                    if (!activeCategoryId) return null; // semua kategori penuh
                    try {
                        newChannel = await interaction.guild.channels.create({
                            name: channelName,
                            type: 0, // Text Channel
                            parent: activeCategoryId,
                            permissionOverwrites: permissionOverwrites
                        });
                    } catch (createErr) {
                        console.error(`[TIKET] Gagal membuat channel (percobaan ${attempt}):`, createErr.code || '', createErr.message);
                        if (/MAX_CHANNELS|Maximum number of channels in category/i.test(createErr.message || '') && attempt < 6) {
                            fullCats.add(activeCategoryId); // kategori ternyata penuh -> pakai kategori berikutnya
                            continue;
                        }
                        if (attempt >= 3 || [50013, 30013].includes(createErr.code)) throw createErr; // izin / batas server -> tidak bisa diulang
                        await new Promise(r => setTimeout(r, 1500 * attempt));
                        // Timeout tapi channel ternyata SUDAH terbuat di Discord -> pakai itu, jangan buat dobel
                        const made = interaction.guild.channels.cache.find(c => c.name === channelName && TICKET_CATEGORY_IDS.includes(c.parentId));
                        if (made) newChannel = made;
                    }
                }

                try {
                    await Ticket.create({
                        channelId: newChannel.id,
                        creatorId: interaction.user.id,
                        ticketType: type,
                        ...(FX ? FX.ticketExtraFields(interaction, type) : {})
                    });
                    if (FX) FX.usernameLocked(interaction, newChannel.id); // username -> tiket ini (daftar di memori)
                } catch (dbErr) {
                    // DB gagal -> hapus channel lagi, jangan sampai ada channel "yatim" yang tidak bisa di-close/dipindah
                    console.error('❌ Gagal simpan tiket ke DB, channel dibatalkan:', dbErr.message);
                    await newChannel.delete().catch(() => {});
                    throw dbErr;
                }
                return newChannel;
            } finally {
                if (FX) FX.warDequeue(interaction); // keluar dari hitungan antrean War SETELAH pesanannya tersimpan
            } });

            if (queueNote) await queueNote; // pesan antrean pasti terkirim duluan, baru hasilnya
            if (ticketChannel?.alreadyReplied) return; // sudah diberi tahu "stok habis" saat masih antre
            if (ticketChannel?.fxBlock) return interaction.editReply({ content: ticketChannel.fxBlock });
            if (!ticketChannel) {
                if (FX) FX.health.categoriesFull(); // owner diberi tahu: semua kategori tiket penuh
                if (FX) await FX.warAbort(interaction); // War: pesanan Robux dikembalikan
                return interaction.editReply(ticketClosedReply(type)).catch(() => {}); // semua kategori penuh
            }

            // Mulai di sini channel tiket SUDAH JADI & tercatat. Apa pun yang gagal setelah ini (kirim form, balasan)
            // TIDAK boleh membuat pembeli mengira tiketnya gagal, dan pesanan War-nya tidak boleh dikembalikan.
            try {

            // Susun Embed Tiket
            const typeLabels = {
                'community': '💎 Robux Community',
                'robux_plus': '🏷️ Robux Send Plus',
                'support': '🛟 Support Ticket',
                'vilog': '💳 Robux Vilog',
                'gamepass': '💰 Robux Gamepass',
                'gig': '🎁 Gift In-Game',
                'limited': '👑 Limited Item',
                'mm': '💼 Middleman'
            };

            const ticketEmbed = new EmbedBuilder()
                .setColor(0x4F4580)
                .setTitle(`🎫 Order Tiket: ${typeLabels[type]}`)
                .setDescription(`Halo <@${interaction.user.id}>! Terima kasih telah membuka tiket. Silakan tunggu staf kami untuk merespons ${type === 'support' ? 'keperluan' : 'pesanan'} Anda.\n\n**${type === 'support' ? 'Data Tiket' : 'Data Pemesanan'}:**`)
                .setThumbnail(interaction.user.displayAvatarURL());

            // Masukkan data form ke Embed
            if (['community', 'robux_plus', 'vilog'].includes(type)) {
                ticketEmbed.addFields(
                    { name: '👤 Username Roblox', value: `\`${interaction.fields.getTextInputValue('user_roblox')}\``, inline: true },
                    { name: '💰 Jumlah Robux', value: (FX ? FX.robuxFormText(interaction.fields.getTextInputValue('jml_robux')) : `**${interaction.fields.getTextInputValue('jml_robux')} R$**`), inline: true }
                );
            } else if (type === 'support') {
                ticketEmbed.addFields(
                    { name: '👤 Username Roblox', value: `\`${interaction.fields.getTextInputValue('user_roblox')}\``, inline: true },
                    { name: '📝 Keperluan', value: interaction.fields.getTextInputValue('keperluan').slice(0, 1024) || '-', inline: false }
                );
            } else if (type === 'gamepass') {
                ticketEmbed.addFields({ name: '💰 Jumlah Robux', value: (FX ? FX.robuxFormText(interaction.fields.getTextInputValue('jml_robux')) : `**${interaction.fields.getTextInputValue('jml_robux')} R$**`), inline: true });
            } else if (type === 'gig') {
                ticketEmbed.addFields(
                    { name: '👤 Username Roblox', value: `\`${interaction.fields.getTextInputValue('user_roblox')}\``, inline: true },
                    { name: '💰 Jumlah Robux', value: (FX ? FX.robuxFormText(interaction.fields.getTextInputValue('jml_robux')) : `**${interaction.fields.getTextInputValue('jml_robux')} R$**`), inline: true },
                    { name: '🗺️ Nama Map', value: interaction.fields.getTextInputValue('nama_map'), inline: false },
                    { name: '🎁 Nama Item', value: interaction.fields.getTextInputValue('nama_item'), inline: false }
                );
            } else if (type === 'limited') {
                ticketEmbed.addFields(
                    { name: '👤 Username Roblox', value: `\`${interaction.fields.getTextInputValue('user_roblox')}\``, inline: true },
                    { name: '👑 Nama Limited', value: interaction.fields.getTextInputValue('nama_limited'), inline: true },
                    { name: '♻️ Status Tumbal', value: interaction.fields.getTextInputValue('tumbal'), inline: false }
                );
            } else if (type === 'mm') {
                ticketEmbed.addFields(
                    { name: '🛒 Pembeli', value: `<@${foundPembeli.id}>`, inline: true },
                    { name: '🏪 Penjual', value: `<@${foundPenjual.id}>`, inline: true },
                    { name: '💵 Jumlah Transaksi', value: `**${mmUang}**`, inline: false }
                );
            }

            const actionRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('ta_claim').setLabel('🎯 Claim Ticket').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId('ta_close').setLabel('🔒 Close Ticket').setStyle(ButtonStyle.Danger)
            );

            const roleVibeOwner = '1489612423521374309'; // Vibe Owner — role yang handle tiket
            const userHandlerId = '1192277645065470012'; // User spesifik yang juga handle tiket
            const msgContent = type === 'mm' && mmPings !== ''
                ? `Memanggil para pihak: ${mmPings}\n<@&${roleVibeOwner}> <@${userHandlerId}>`
                : `<@${interaction.user.id}> <@&${roleVibeOwner}> <@${userHandlerId}>`;
            await discordRetry(() => ticketChannel.send({
                content: msgContent,
                embeds: [ticketEmbed],
                components: [actionRow],
                allowedMentions: { parse: ['users', 'roles'] }
            }));
            } catch (sendErr) {
                console.error('[TIKET] Channel tiket sudah dibuat, tapi pesan form gagal dikirim:', sendErr.code || '', sendErr.message);
                await ticketChannel.send({ content: `<@${interaction.user.id}> Tiket kamu sudah dibuat. Silakan tulis pesananmu di sini, staf akan segera membantu.`, allowedMentions: { users: [interaction.user.id] } }).catch(() => {});
            }

            await interaction.editReply(`✅ Tiket berhasil dibuat! Silakan menuju ${ticketChannel}`).catch(e => console.error('[TIKET] Balasan "tiket dibuat" gagal terkirim:', e.code || '', e.message));
            // --- FITUR: status eligible, info Pre-Order, draft invoice (di belakang, tidak menahan pembuatan tiket) ---
            if (FX) FX.afterTicketCreated({ channel: ticketChannel, type, interaction, gate: fxGate });
            return;

        } catch (e) {
            console.error('[TIKET] Tiket gagal dibuat:', e?.code || '', e?.message || e);
            if (FX) FX.health.ticketFailed(e); // owner diberi tahu penyebabnya
            if (FX) { FX.warDequeue(interaction); await FX.warAbort(interaction); } // War: pesanan & antrean dikembalikan
            // Community sudah ditutup sementara itu -> pesan "ditutup", bukan pesan error
            const closedMsg = FX ? FX.closedInLock(interaction, type) : null;
            return interaction.editReply(closedMsg || ticketClosedReply(type)).catch(() => {}); // gangguan -> pesan "ditutup", bukan pesan error
        }
    }

    // --- AUTO-CLOSE: TOMBOL "JANGAN TUTUP" ---
    if (interaction.isButton() && interaction.customId === 'ac_cancel') {
        return handleAutoCloseCancelButton(interaction);
    }
    if (interaction.isButton() && ['ac_closenow', 'ac_closenow_yes', 'ac_closenow_no'].includes(interaction.customId)) {
        return handleAutoCloseNowButton(interaction);
    }
    // --- TICKET ACTION BUTTONS (CLAIM / CLOSE / UNCLAIM) ---
    if (interaction.isButton() && interaction.customId.startsWith('ta_')) {
        const action = interaction.customId;
        const ticketData = await Ticket.findOne({ channelId: interaction.channel.id });

        if (!ticketData) return interaction.reply({ content: '❌ Data tiket tidak ditemukan di sistem.', flags: MessageFlags.Ephemeral });

        const isStaff = interaction.member.roles.cache.some(r => ['1489612423521374309', '1489612221544665231', '1519076541055897670'].includes(r.id));
        
        // CLAIM TICKET
        if (action === 'ta_claim') {
            if (!isStaff) return interaction.reply({ content: '❌ Hanya staf yang bisa meng-claim tiket ini.', flags: MessageFlags.Ephemeral });
            if (ticketData.claimedBy) return interaction.reply({ content: `❌ Tiket ini sudah diklaim oleh <@${ticketData.claimedBy}>!`, flags: MessageFlags.Ephemeral });

            await interaction.deferUpdate();
            
            ticketData.claimedBy = interaction.user.id;
            await ticketData.save();

            const newRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('ta_unclaim').setLabel('🔄 Unclaim').setStyle(ButtonStyle.Secondary),
                new ButtonBuilder().setCustomId('ta_close').setLabel('🔒 Close Ticket').setStyle(ButtonStyle.Danger)
            );
            // dibaca ulang di dalam antrean form -> tidak menimpa perubahan form lain (mis. form Support ikut invoice)
            const editClaim = async () => {
                const fresh = await interaction.message.fetch().catch(() => interaction.message);
                const oldEmbed = EmbedBuilder.from(fresh.embeds[0]);
                oldEmbed.setFields((oldEmbed.data.fields || []).filter(f => !f.name.includes('Status Tiket')))
                        .setColor(0x57F287) // Hijau
                        .addFields({ name: '🎯 Status Tiket', value: `Diklaim oleh: <@${interaction.user.id}>\nPada: <t:${Math.floor(Date.now() / 1000)}:f>`, inline: false });
                await fresh.edit({ embeds: [oldEmbed], components: [newRow] });
            };
            await (FX ? FX.formLock(interaction.channel.id, editClaim) : editClaim());
            await interaction.followUp({ content: `✅ Tiket telah berhasil kamu *claim*, <@${interaction.user.id}>!`, flags: MessageFlags.Ephemeral });
        }

        // UNCLAIM TICKET
        if (action === 'ta_unclaim') {
            if (ticketData.claimedBy !== interaction.user.id && !interaction.member.permissions.has('Administrator')) {
                return interaction.reply({ content: '❌ Kamu tidak bisa melakukan unclaim tiket yang bukan milikmu.', flags: MessageFlags.Ephemeral });
            }

            await interaction.deferUpdate();

            ticketData.claimedBy = null;
            await ticketData.save();

            const originalRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('ta_claim').setLabel('🎯 Claim Ticket').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId('ta_close').setLabel('🔒 Close Ticket').setStyle(ButtonStyle.Danger)
            );
            const editUnclaim = async () => {
                const fresh = await interaction.message.fetch().catch(() => interaction.message);
                const oldEmbed = EmbedBuilder.from(fresh.embeds[0]);
                // Hapus field Status claim (dicari dari namanya, bukan "field terakhir")
                oldEmbed.setFields((oldEmbed.data.fields || []).filter(f => !f.name.includes('Status Tiket')));
                oldEmbed.setColor(0x4F4580);
                await fresh.edit({ embeds: [oldEmbed], components: [originalRow] });
            };
            await (FX ? FX.formLock(interaction.channel.id, editUnclaim) : editUnclaim());
            await interaction.channel.send({ content: `🔄 <@${interaction.user.id}> melepaskan claim dari tiket ini. Admin lain kini dapat melakukan claim.` });
        }

        // CLOSE TICKET (Generate ringan, gak pakai library HTML)
        if (action === 'ta_close') {
            if (!isStaff) return interaction.reply({ content: '❌ Hanya staf yang bisa menutup tiket.', flags: MessageFlags.Ephemeral });

            // Mencegah klik beruntun
            const msgId = interaction.message.id;
            if (isUpdating.has(`tc_close_${msgId}`)) return interaction.reply({ content: '⏳ Tiket sedang ditutup...', flags: MessageFlags.Ephemeral });
            isUpdating.add(`tc_close_${msgId}`);

            closingTicketChannels.add(interaction.channel.id); // jangan dipindah saat sedang ditutup
            await interaction.reply({ content: '🔒 Menyiapkan data dan menutup tiket... Channel akan terhapus sebentar lagi.' });
            
            try {
                // Transcript lengkap (isi invoice + semua lampiran disalin ke channel log) WAJIB tersimpan dulu.
                // Kalau gagal tersimpan, tiket TIDAK dihapus.
                const result = await closeTicketWithTranscript(interaction.channel, ticketData, {
                    closedByText: `<@${interaction.user.id}>`,
                    strictAttachments: false // tutup manual: lampiran yang gagal disalin tetap dicatat linknya
                });
                if (!result.ok) {
                    closingTicketChannels.delete(interaction.channel.id);
                    await interaction.followUp({ content: `❌ Tiket **tidak** ditutup: ${result.reason}. Silakan coba lagi.`, flags: MessageFlags.Ephemeral }).catch(() => {});
                }
            } catch (err) {
                console.error("Gagal saat close tiket:", err);
                closingTicketChannels.delete(interaction.channel.id); // gagal hapus -> boleh dipindah lagi
            } finally {
                isUpdating.delete(`tc_close_${msgId}`);
            }
        }
    }

    
    // ----- BUTTON LEADERBOARD PAGINATION -----
    if (interaction.isButton() && (interaction.customId.startsWith('lb_prev_') || interaction.customId.startsWith('lb_next_'))) {
        // Anti-spam: kalau masih proses, ignore
        const msgId = interaction.message.id;
        if (isUpdating.has(msgId)) {
            return interaction.deferUpdate().catch(() => {});
        }
        isUpdating.add(msgId);

        try {
            // Hitung halaman tujuan
            const parts = interaction.customId.split('_');
            const direction = parts[1]; // 'prev' atau 'next'
            const currentPage = parseInt(parts[2], 10) || 1;
            const targetPage = lbClampPage(direction === 'next' ? currentPage + 1 : currentPage - 1);

            const cachedBoard = lbGetCachedPage(targetPage, true);
            if (cachedBoard) {
                // Halaman sudah tersimpan -> langsung tampil (1 request saja)
                await interaction.update({ embeds: cachedBoard.embeds, components: cachedBoard.components });
            } else {
                // Belum tersimpan -> tampilkan Loading dulu (acknowledge interaction), lalu isi halaman
                const disabledRow = new ActionRowBuilder()
                    .addComponents(
                        new ButtonBuilder().setCustomId('lb_loading_prev').setLabel('Loading...').setStyle(ButtonStyle.Secondary).setDisabled(true),
                        new ButtonBuilder().setCustomId('lb_loading_next').setLabel('Loading...').setStyle(ButtonStyle.Secondary).setDisabled(true)
                    );
                await interaction.update({ components: [disabledRow] });
                const boardData = await generateLeaderboard(targetPage);
                await interaction.editReply({ embeds: boardData.embeds, components: boardData.components });
            }

            // Siapkan halaman lain di belakang layar -> klik Prev/Next selanjutnya langsung tampil
            lbWarmAll().catch(() => {});
        } catch (err) {
            console.error("Button pagination error:", err.message);
            // Jangan biarkan tombol macet di "Loading...": coba tampilkan ulang halaman yang tadi
            try {
                const parts = interaction.customId.split('_');
                const fallback = await generateLeaderboard(parseInt(parts[2], 10) || 1);
                await interaction.message.edit({ embeds: fallback.embeds, components: fallback.components });
            } catch (e) {}
        } finally {
            isUpdating.delete(msgId);
        }
        return;
    }
// ----- INVOICE BUTTONS -----
    if (interaction.isButton() && interaction.customId.startsWith('inv_')) {
        const allowedRolesInv = ['1489612423521374309', '1489612221544665231'];
        const hasRoleInv = interaction.member.roles.cache.some(role => allowedRolesInv.includes(role.id));
        
        const parts = interaction.customId.split('_');
        const action = parts[1]; // cancel, bca, qris, dana, gopay, done
        const invoiceMsgId = parts[parts.length - 1]; // Ambil ID dari array terakhir

        if ((action === 'cancel' || action === 'done') && !hasRoleInv) {
            return interaction.reply({ content: '❌ Hanya Owner dan Handler yang bisa menekan tombol ini.', flags: MessageFlags.Ephemeral });
        }

        if (action === 'cancel') {
            await interaction.deferUpdate();
            try { await interaction.message.delete(); } catch (e) {}
            try {
                await InvoiceTracker.deleteOne({ messageId: invoiceMsgId });
                schedulePanelStockUpdate();
            } catch (e) {}
            if (FX) FX.onInvoiceCancelled(invoiceMsgId); // lepas kode unik & antrean verifikasi
            return;
        }

        if (['bca', 'qris', 'dana', 'gopay'].includes(action)) {
            // --- VALIDASI LIMIT QRIS: transaksi >= Rp 300.000 cuma bisa dibuka Admin ---
            if (action === 'qris' && !hasRoleInv) {
                let totalHargaCheck = 0;
                const embedCheck = interaction.message.embeds[0];
                if (embedCheck && embedCheck.fields) {
                    for (const field of embedCheck.fields) {
                        if (field.name.includes('Total Harga') || field.name.includes('Total Bayar')) {
                            const numMatch = field.value.replace(/[^\d]/g, '');
                            if (numMatch) totalHargaCheck = parseInt(numMatch);
                        }
                    }
                }

                if (totalHargaCheck >= 300000) {
                    const warnEmbed = new EmbedBuilder()
                        .setColor(0xFEE75C)
                        .setTitle('⚠️ QRIS hanya untuk Transaksi dibawah RP 300.000')
                        .setDescription('Silahkan gunakan metode pembayaran lainnya(DANA/GOPAY/BCA!)\n\nSilahkan konfirmasi terlebih dahulu kepada admin jika anda dari luar negri dan hanya bisa menggunakan qris untuk payment.\n\n**NOTE:** Jika memaksa membayar ke QRIS tanpa konfirmasi ke admin terlebih dahulu, maka akan ada **pengurangan jumlah robux/item** yang dikirimkan!');
                    return interaction.reply({ embeds: [warnEmbed], flags: MessageFlags.Ephemeral });
                }
            }

            if (isUpdating.has(interaction.message.id)) {
                return interaction.reply({ content: '⏳ Mohon tunggu, metode sedang dimuat...', flags: MessageFlags.Ephemeral });
            }
            isUpdating.add(interaction.message.id);
            await interaction.deferUpdate();

            try {
                const embedPay = new EmbedBuilder().setTimestamp();
                if (action === 'bca') {
                    embedPay.setColor(0x003D79).setTitle('🏦 Transfer Bank BCA VibeBlox').addFields({ name: '👤 Atas Nama', value: '**Angel Vinny Vincentia Pelawi**' }, { name: '🔢 No. Rekening', value: '**8205363625**' }, { name: '🏦 Bank', value: '**BCA**' }).setFooter({ text: 'VibeBlox Payment' });
                } else if (action === 'qris') {
                    embedPay.setColor(0x4F4580).setTitle('💳 Pembayaran QRIS VibeBlox').setDescription('Silakan scan QRIS di bawah ini untuk melakukan pembayaran.').setImage('https://cdn.discordapp.com/attachments/1500317839507062897/1549162963695444079/qr_ID1026513310379_15.09.26_1789418946_1789418947032.jpg?ex=6aa9b1f0&is=6aa86070&hm=dafc1f013d11eb285bb37728fa7551a10fca68da44cc07530fba82e43d0ad6cb&').setFooter({ text: 'VibeBlox Payment' });
                } else if (action === 'dana') {
                    embedPay.setColor(0x108EE9).setTitle('💙 Pembayaran Dana VibeBlox').addFields({ name: '👤 Atas Nama', value: '**Muhammad Ikhsan Fadillah**' }, { name: '📱 Nomor Dana', value: '**08119931329**' }, { name: '💳 Platform', value: '**Dana**' }).setFooter({ text: 'VibeBlox Payment' });
                } else if (action === 'gopay') {
                    embedPay.setColor(0x00AED6).setTitle('💚 Pembayaran GoPay VibeBlox').addFields({ name: '👤 Atas Nama', value: '**Muhammad Ikhsan Fadillah**' }, { name: '📱 Nomor GoPay', value: '**08119931329**' }, { name: '💳 Platform', value: '**GoPay**' }).setFooter({ text: 'VibeBlox Payment' });
                }

                // QRIS bernominal otomatis (kalau aktif & lolos semua pemeriksaan), selain itu QRIS statis dari QRIS yang sedang aktif
                let fxQris = (action === 'qris' && FX) ? await FX.buildQrisPayment(interaction.message) : null;
                if (action === 'qris' && FX && !fxQris) fxQris = await FX.buildStaticQrisPayment();
                if (action === 'qris' && FX && !fxQris) {
                    // QRIS aktif belum bisa dipastikan (database sedang lambat) -> JANGAN tampilkan QRIS yang mungkin salah
                    await interaction.followUp({ content: '⏳ QRIS sedang dimuat. Tekan tombol **QRIS** lagi sebentar ya.', flags: MessageFlags.Ephemeral });
                    return; // tombol QRIS tetap aktif
                }
                await interaction.followUp(fxQris || { embeds: [embedPay] });
                // metode yang terakhir dibuka pembeli -> dipakai otomatis saat Done (staf tidak perlu memilih)
                InvoiceRecord.updateOne({ messageId: interaction.message.id }, { $set: { payMethod: action } }).catch(() => {});

                const newComponents = interaction.message.components.map(row => {
                    const newRow = ActionRowBuilder.from(row);
                    newRow.components.forEach(btn => {
                        if (btn.data.custom_id === interaction.customId) {
                            btn.setDisabled(true);
                        }
                    });
                    return newRow;
                });

                await interaction.message.edit({ components: newComponents });
            } catch (err) {
                console.error("Payment button error:", err);
            } finally {
                isUpdating.delete(interaction.message.id);
            }
            return;
        }

        // --- DONE: LANGSUNG KE METODE PEMBAYARAN ---
        if (action === 'done') {
            const msgId = interaction.message.id;
            const typeValue = parts.slice(2, -1).join('_'); // Mengambil tipe yang disisipkan dari command awal
            
            if (isUpdating.has(`inv_done_${msgId}`)) {
                return interaction.reply({ content: '⏳ Proses Done sedang berlangsung...', flags: MessageFlags.Ephemeral });
            }
            isUpdating.add(`inv_done_${msgId}`);

            try {
                // Disable Done button (loading state)
                const currentComponents = interaction.message.components.map(row => {
                    const newRow = ActionRowBuilder.from(row);
                    newRow.components.forEach(btn => {
                        if (btn.data.custom_id && btn.data.custom_id.startsWith('inv_done')) {
                            btn.setDisabled(true).setLabel('⏳ Processing...');
                        }
                    });
                    return newRow;
                });
                await interaction.update({ components: currentComponents });
                watchDoneButton(interaction.channel, msgId); // tidak diselesaikan dalam 3 menit -> tombol Done aktif lagi

                // Step 1: Langsung Pilih Metode Pembayaran (ephemeral)
                const typeNames = { 'community': 'Community', 'gamepass_after': 'Gamepass After', 'gamepass_before': 'Gamepass Before', 'gig': 'GIG', 'vilog': 'Vilog', 'robux_plus': 'Robux Plus' };

                // Langsung konfirmasi Yakin/Tidak (tanpa pilih metode). Metode = tombol pembayaran yang terakhir
                // dibuka pembeli di invoice (BCA/QRIS/DANA/GOPAY); QRIS -> QRIS yang sedang aktif; tidak ada -> Lainnya.
                const fxRecDone = FX ? await FX.bayar.getRecord(msgId).catch(() => null) : null;
                const method = ['bca', 'qris', 'dana', 'gopay'].includes(fxRecDone?.payMethod) ? fxRecDone.payMethod : 'lainnya';
                const methodLabel = method === 'qris' && FX ? `QRIS ${FX.bayar.qrisProfile().label}`
                    : ({ bca: 'BCA', dana: 'Dana', gopay: 'GoPay', lainnya: 'Lainnya' }[method]);
                const confirmRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`invf_confirm_yes_${method}_${typeValue}_${msgId}`).setLabel('✅ Yakin').setStyle(ButtonStyle.Success),
                    new ButtonBuilder().setCustomId(`invf_confirm_no_${msgId}`).setLabel('❌ Tidak').setStyle(ButtonStyle.Danger)
                );
                const confirmEmbed = new EmbedBuilder().setColor(0xFEE75C).setTitle('⚠️ Konfirmasi')
                    .setDescription(`Tipe: **${typeNames[typeValue] || typeValue}**\nMetode: **${methodLabel}**${method === 'lainnya' ? ' *(pembeli tidak membuka tombol pembayaran)*' : ''}\n\nApakah kamu yakin ingin menyelesaikan invoice ini?`);

                await interaction.followUp({ embeds: [confirmEmbed], components: [confirmRow], flags: MessageFlags.Ephemeral });
            } catch (err) {
                console.error("Invoice Done error:", err.message);
                isUpdating.delete(`inv_done_${msgId}`);
                // Re-enable Done button
                try {
                    const origComponents = interaction.message.components.map(row => {
                        const newRow = ActionRowBuilder.from(row);
                        newRow.components.forEach(btn => {
                            if (btn.data.custom_id && btn.data.custom_id.startsWith('inv_done')) {
                                btn.setDisabled(false).setLabel('✅ Done');
                            }
                        });
                        return newRow;
                    });
                    await interaction.message.edit({ components: origComponents });
                } catch (e) {}
            }
            return;
        }
        return;
    }

    // ----- INVOICE FLOW BUTTONS (ephemeral steps) -----
    if (interaction.isButton() && interaction.customId.startsWith('invf_')) {
        const allowedRolesInv = ['1489612423521374309', '1489612221544665231'];
        const hasRoleInv = interaction.member.roles.cache.some(role => allowedRolesInv.includes(role.id));
        if (!hasRoleInv) {
            return interaction.reply({ content: '❌ Hanya Owner dan Handler.', flags: MessageFlags.Ephemeral });
        }

        const customId = interaction.customId;
        const lastUnderscoreIdx = customId.lastIndexOf('_');
        const invoiceMsgId = customId.substring(lastUnderscoreIdx + 1);

        // Helper: re-enable Done button on invoice message
        const reEnableDone = async () => {
            isUpdating.delete(`inv_done_${invoiceMsgId}`);
            stopDoneWatch(invoiceMsgId);
            await restoreDoneButton(interaction.channel, invoiceMsgId);
        };

        // --- CANCEL at any step ---
        if (customId.startsWith('invf_cancel_') || customId.startsWith('invf_confirm_no_')) {
            await interaction.update({ content: '❌ Proses dibatalkan.', embeds: [], components: [] });
            await reEnableDone();
            return;
        }

        // --- Step 2 result: Metode Pembayaran dipilih → Konfirmasi ---
        if (customId.startsWith('invf_pay_')) {
            const withoutPrefix = customId.replace('invf_pay_', '');
            const segmentBeforeMsgId = withoutPrefix.substring(0, withoutPrefix.lastIndexOf('_'));
            const method = segmentBeforeMsgId.substring(0, segmentBeforeMsgId.indexOf('_'));
            const typeValue = segmentBeforeMsgId.substring(segmentBeforeMsgId.indexOf('_') + 1);

            const typeNames = { 'community': 'Community', 'gamepass_after': 'Gamepass After', 'gamepass_before': 'Gamepass Before', 'gig': 'GIG', 'vilog': 'Vilog', 'robux_plus': 'Robux Plus' };
            const methodNames = { 'qris': 'QRIS', 'qrisdana': 'QRIS DANA', 'qrisshopee': 'QRIS ShopeePay', 'bca': 'BCA', 'dana': 'Dana', 'gopay': 'GoPay', 'lainnya': 'Lainnya' };

            const confirmEmbed = new EmbedBuilder().setColor(0xFEE75C).setTitle('⚠️ Konfirmasi')
                .setDescription(`Tipe: **${typeNames[typeValue] || typeValue}**\nMetode: **${method === 'qris' && FX ? `QRIS ${FX.bayar.qrisProfile().label}` : (methodNames[method] || method)}**\n\nApakah kamu yakin ingin menyelesaikan invoice ini?`);

            const confirmRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`invf_confirm_yes_${method}_${typeValue}_${invoiceMsgId}`).setLabel('✅ Yakin').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId(`invf_confirm_no_${invoiceMsgId}`).setLabel('❌ Tidak').setStyle(ButtonStyle.Danger)
            );

            await interaction.update({ embeds: [confirmEmbed], components: [confirmRow] });
            return;
        }

        // --- Konfirmasi: YAKIN ---
        if (customId.startsWith('invf_confirm_yes_')) {
            const withoutPrefix = customId.replace('invf_confirm_yes_', '');
            const msgIdPart = invoiceMsgId;
            const beforeMsgId = withoutPrefix.substring(0, withoutPrefix.lastIndexOf('_'));
            let methodPick = beforeMsgId.substring(0, beforeMsgId.indexOf('_'));
            // Metode QRIS -> dicatat QRIS yang SEDANG AKTIF saat Done (DANA / ShopeePay, diganti lewat /qrisdana & /qrisshopee)
            // (tombol "QRIS DANA"/"QRIS ShopeePay" versi sebentar yang mungkin masih terbuka tetap diterima)
            let qrisPick = { qrisdana: 'dana', qrisshopee: 'shopee' }[methodPick] || null;
            const method = qrisPick ? 'qris' : methodPick;
            if (method === 'qris' && !qrisPick && FX) { try { qrisPick = FX.bayar.getQrisActive(); } catch (e) { qrisPick = null; } }
            if (qrisPick) methodPick = `qris${qrisPick}`; // label log #store-finance: "QRIS DANA" / "QRIS ShopeePay"
            const typeValue = beforeMsgId.substring(beforeMsgId.indexOf('_') + 1);

            const typeNames = { 'community': 'Community', 'gamepass_after': 'Gamepass After', 'gamepass_before': 'Gamepass Before', 'gig': 'GIG', 'vilog': 'Vilog', 'robux_plus': 'Robux Plus' };
            const methodNames = { 'qris': 'QRIS', 'qrisdana': 'QRIS DANA', 'qrisshopee': 'QRIS ShopeePay', 'bca': 'BCA', 'dana': 'Dana', 'gopay': 'GoPay', 'lainnya': 'Lainnya' };

            const vouchDescriptions = {
                'community': 'Robux Payout Instant',
                'vilog': 'Robux Via Login',
                'gamepass_after': 'Robux Gamepass After',
                'gamepass_before': 'Robux Gamepass Before',
                'gig': 'Robux Gift in-Game',
                'robux_plus': 'Robux Via Send Username'
            };

            await interaction.update({ content: '⏳ Memproses transaksi & generate vouch...', embeds: [], components: [] });

            // --- FITUR: kunci anti dobel (1 invoice hanya bisa tercatat 1x) + catatan transaksi untuk /riwayat & laporan ---
            const fxKey = `inv:${msgIdPart}`;
            let fxMoneyCounted = false;
            let fxHeld = false; // kunci invoice dipegang alur INI (hanya pemegang yang boleh melepas)
            try {
                const invoiceMsg = await interaction.channel.messages.fetch(msgIdPart);
                const invoiceEmbed = invoiceMsg.embeds[0];

                let targetUserId = null;
                let totalHarga = 0;
                let amountRobux = 0;
                let adminUserId = interaction.user.id; 

                if (invoiceEmbed && invoiceEmbed.fields) {
                    for (const field of invoiceEmbed.fields) {
                        if (field.name.includes('Pembeli') && field.value.includes('<@')) {
                            const match = field.value.match(/<@(\d+)>/);
                            if (match) targetUserId = match[1];
                        }
                        if (field.name.includes('Admin') && field.value.includes('<@')) {
                            const match = field.value.match(/<@(\d+)>/);
                            if (match) adminUserId = match[1];
                        }
                        if (field.name.includes('Total Harga') || field.name.includes('Total Bayar')) {
                            const numMatch = field.value.replace(/[^\d]/g, '');
                            if (numMatch) totalHarga = parseInt(numMatch);
                        }
                        if (field.name.includes('Jumlah Robux')) {
                            const numMatch = field.value.replace(/[^\d]/g, '');
                            if (numMatch) amountRobux = parseInt(numMatch);
                        }
                    }
                }

                if (!targetUserId || !totalHarga || !amountRobux) {
                    await interaction.editReply({ content: '❌ Gagal membaca data dari invoice (Pembeli / Total Bayar / Jumlah Robux). Cek invoice-nya, lalu tekan Done lagi.' });
                    await reEnableDone();
                    return;
                }

                if (FX) {
                    const fxRec = await FX.bayar.getRecord(msgIdPart);
                    // Kunci + klaim ATOMIK: uang hanya ditambahkan oleh 1 proses, walau Done ditekan berkali-kali / server lambat
                    const fxLock = await FX.lockDone({
                        key: fxKey, source: 'invoice', buyerId: targetUserId, amount: totalHarga, robux: amountRobux,
                        type: typeValue, method, category: `${typeNames[typeValue] || typeValue} - ${methodNames[methodPick] || methodPick}`,
                        sumber: 'utama', channel: interaction.channel, staffId: interaction.user.id, kodeUnik: fxRec?.kodeUnik || 0,
                        qrisVia: qrisPick // QRIS yang aktif saat Done
                    }, { finalized: DONE_FINISHED.test(invoiceEmbed?.footer?.text || '') });
                    if (!fxLock?.go) {
                        fxMoneyCounted = true; // kunci TIDAK dihapus (sudah dihitung, atau bisa dilanjutkan saat Done ditekan lagi)
                        await interaction.editReply({ content: fxLock?.stop || '❌ Transaksi belum dicatat. Coba Done lagi.' });
                        if (fxLock?.retry) await reEnableDone(); // database lambat -> tombol Done bisa ditekan lagi
                        return;
                    }
                    fxHeld = true;
                }

                // EKSEKUSI DATABASE (penambahan ATOMIK: 2 invoice pembeli yang sama di-Done bersamaan tetap terhitung dua-duanya)
                const userData = await addSpend(fxKey, targetUserId, totalHarga);
                fxMoneyCounted = true; // uang pembeli sudah bertambah -> jangan sampai bisa dihitung 2x
                await addStoreIncome(fxKey, totalHarga);
                if (FX) await FX.finishDone(fxKey); // transaksi selesai -> tampil di riwayat & laporan

                const targetMember = await interaction.guild.members.fetch(targetUserId).catch(() => null);
                await updateSpenderRoles(targetMember, userData);
                scheduleLiveLeaderboardUpdate();

                // UBAH WARNA EMBED
                const doneEmbed = EmbedBuilder.from(invoiceEmbed)
                    .setColor(0x57F287)
                    .setFooter({ text: '✅ Invoice Selesai • VibeBlox' });

                const disabledComponents = invoiceMsg.components.map(row => {
                    const newRow = ActionRowBuilder.from(row);
                    newRow.components.forEach(btn => {
                        btn.setDisabled(true);
                        if (btn.data.custom_id?.startsWith('inv_done')) btn.setLabel('✅ Selesai'); // ganti label "⏳ Processing..."
                    });
                    return newRow;
                });

                await invoiceMsg.edit({ embeds: [doneEmbed], components: disabledComponents });

                // LOG STORE FINANCE
                const financeChannelId = '1489665490770067678';
                const kategori = `${typeNames[typeValue] || typeValue} - ${methodNames[methodPick] || methodPick}`;
                let pembeliDisplay = `<@${targetUserId}>`;
                if (targetMember) pembeliDisplay = `<@${targetUserId}>\n(${targetMember.displayName} • @${targetMember.user.username})`;

                const historyEmbed = new EmbedBuilder()
                    .setColor(0x57F287)
                    .setTitle('✅ Uang Masuk Dicatat!')
                    .addFields(
                        { name: '👤 Pembeli', value: pembeliDisplay, inline: true },
                        { name: '💰 Nominal', value: `**Rp ${formatRupiah(totalHarga)}**`, inline: true },
                        { name: '🛒 Kategori', value: kategori, inline: true },
                        { name: '📊 Total spent user', value: `**Rp ${formatRupiah(userData.uangMasuk)}**`, inline: false }
                    )
                    .setTimestamp();

                try {
                    const financeChannel = await client.channels.fetch(financeChannelId);
                    if (financeChannel) await financeChannel.send({ embeds: [historyEmbed] });
                } catch (e) { console.error("Gagal kirim ke store-finance:", e.message); }

                // GENERATE AUTO VOUCH (MENGGUNAKAN TIPE DARI COMMAND AWAL)
                const separator = '──────────────────────────────';
                const vouchDesc = vouchDescriptions[typeValue] || 'Robux';
                const vouchTemplate = `+vouch robux <@${adminUserId}> ${amountRobux} ${vouchDesc}`;

                const autoVouchEmbed = new EmbedBuilder()
                    .setColor(0x57F287)
                    .setTitle('📥 Bantu Vouch! ')
                    .setDescription(`Silahkan Kirim Teks Vouch dibawah ini Ke Channel <#1488903383963406507> ya!\n${separator}\n**📱 Pengguna HP:** Tekan dan tahan teks vouch di paling bawah, Lalu pencet **Copy Text**. \n**💻 Pengguna PC:** Blok teks paling bawah lalu tekan **CTRL+C**.\n${separator}\n\n**👇 SALIN TEKS VOUCH DI BAWAH INI:**`);

                await interaction.channel.send({ embeds: [autoVouchEmbed] });
                await interaction.channel.send({ content: vouchTemplate });

                stopDoneWatch(msgIdPart);
                await interaction.editReply({ content: '✅ Invoice selesai! Pencatatan dan Auto-Vouch berhasil diproses.', components: [] });

                // --- PANEL STOCK: invoice sudah selesai (dibayar+autovouch) -> lepas dari tracking stock ---
                try {
                    await InvoiceTracker.deleteOne({ messageId: msgIdPart });
                    schedulePanelStockUpdate();
                } catch (e) {}

                // --- VOUCH TRACKING: pastikan tiap invoice (bukan cuma tiap ticket) butuh vouch sendiri.
                // Kalau ini invoice PERTAMA di ticket ini -> bikin record baru + tambah field ke form.
                // Kalau ini invoice KE-2/KE-3+ di ticket yang SAMA -> RESET status vouch balik ke pending
                // dan update doneAt ke waktu SEKARANG (jangan asal skip, karena vouch buat invoice
                // sebelumnya BUKAN vouch yang sama buat invoice ini). ---
                try {
                    const existingVouchDoc = await TicketVouch.findOne({ channelId: interaction.channel.id });
                    const ticketDoc = await Ticket.findOne({ channelId: interaction.channel.id });
                    // Pembeli = user di kolom "Pembeli" invoice (orang yang menerima teks vouch),
                    // bukan sekadar pembuat tiket (bisa beda, misal tiket middleman / dibukakan teman)
                    const buyerId = targetUserId || (ticketDoc ? ticketDoc.creatorId : (existingVouchDoc ? existingVouchDoc.buyerId : null));

                    if (buyerId) {
                        const formMessages = await interaction.channel.messages.fetch({ limit: 5, after: interaction.channel.id });
                        const formMsg = formMessages.find(m => m.author.id === client.user.id && m.embeds[0]?.title?.startsWith('🎫 Order Tiket'));

                        if (formMsg) {
                            const oldFormEmbed = formMsg.embeds[0];
                            const hasStatusField = oldFormEmbed.fields.some(f => f.name === '🗣️ Status Vouch');
                            const updatedFields = hasStatusField
                                ? oldFormEmbed.fields.map(f =>
                                    f.name === '🗣️ Status Vouch'
                                        ? { name: f.name, value: '⏳ Belum melakukan vouches', inline: f.inline }
                                        : f
                                  )
                                : [...oldFormEmbed.fields, { name: '🗣️ Status Vouch', value: '⏳ Belum melakukan vouches', inline: false }];
                            const newFormEmbed = EmbedBuilder.from(oldFormEmbed).setFields(updatedFields);
                            await formMsg.edit({ embeds: [newFormEmbed] });

                            if (existingVouchDoc) {
                                // Invoice ke-2/ke-3+ di ticket yang sama -> reset, bukan skip
                                existingVouchDoc.vouched = false;
                                existingVouchDoc.buyerId = buyerId; // invoice baru bisa untuk pembeli berbeda
                                existingVouchDoc.doneAt = new Date();
                                existingVouchDoc.messageId = formMsg.id;
                                await existingVouchDoc.save();
                            } else {
                                // Invoice pertama di ticket ini
                                await TicketVouch.create({
                                    channelId: interaction.channel.id,
                                    messageId: formMsg.id,
                                    buyerId: buyerId,
                                    vouched: false,
                                    doneAt: new Date()
                                });
                            }
                        }
                    }
                } catch (e) {
                    console.error('Gagal setup vouch tracking:', e.message);
                }

                // AUTO-CLOSE: transaksi baru selesai -> hitung mundur lama dibatalkan, tunggu vouch untuk transaksi ini
                autoCloseDisarm(interaction.channel.id, 'ada transaksi baru yang selesai, menunggu vouch').catch(() => {});
                // [UBAH NAMA CHANNEL JADI -DONE]
                if (!interaction.channel.name.endsWith('-done')) {
                    interaction.channel.setName(`${interaction.channel.name}-done`).catch(e => console.log("Abaikan: Rate limit rename (Tambah done)"));
                }
                // --- FITUR: tutup antrean bayar / kode unik, rencana payout Community ---
                if (FX) FX.afterDone({ kind: 'main', channel: interaction.channel, invoiceMessageId: msgIdPart, type: typeValue, buyerId: targetUserId, robux: amountRobux });

            } catch (err) {
                console.error("Invoice confirm error:", err?.stack || err?.message || err);
                if (FX) FX.doneErrorAlarm(interaction.channel, err);
                // catatan TIDAK dihapus: proses ulang melanjutkan (penambahan uang ber-cap invoice -> tidak mungkin dobel)
                const retryRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(customId).setLabel('🔁 Proses ulang').setStyle(ButtonStyle.Primary));
                await interaction.editReply({ content: '❌ Terjadi error saat memproses invoice. Tekan **🔁 Proses ulang** di bawah atau **Done** lagi — aman, uang tidak akan terhitung dua kali.', components: [retryRow] }).catch(() => {});
                stopDoneWatch(msgIdPart);
                await restoreDoneButton(interaction.channel, msgIdPart);
            } finally {
                isUpdating.delete(`inv_done_${msgIdPart}`);
                if (FX && fxHeld) FX.releaseDone(fxKey);
            }
            return;
        }
        return;
    }

    // =========================================================================
    // === PARTNER INVOICE BUTTONS & FLOW (KHUSUS ROLE PARTNER) ===
    // =========================================================================
    if (interaction.isButton() && (interaction.customId.startsWith('pinv_') || interaction.customId.startsWith('pinvf_'))) {
        const rolePartnerId = '1519076541055897670';
        if (!interaction.member.roles.cache.has(rolePartnerId)) {
            return interaction.reply({ content: '❌ Hanya Partner yang bisa menekan tombol ini.', flags: MessageFlags.Ephemeral });
        }

        const customId = interaction.customId;
        
        // --- BUTTON UTAMA: CANCEL & DONE ---
        if (customId.startsWith('pinv_')) {
            const parts = customId.split('_');
            const action = parts[1]; // cancel atau done
            const invoiceMsgId = parts[parts.length - 1];

            if (action === 'cancel') {
                await interaction.deferUpdate();
                try { await interaction.message.delete(); } catch (e) {}
                return;
            }

            // --- DONE: LANGSUNG KE KONFIRMASI YAKIN/TIDAK ---
            if (action === 'done') {
                const typeValue = parts.slice(2, -1).join('_'); // Mengambil tipe yang disisipkan dari command awal

                if (isUpdating.has(`pinv_done_${invoiceMsgId}`)) {
                    return interaction.reply({ content: '⏳ Proses sedang berlangsung...', flags: MessageFlags.Ephemeral });
                }
                isUpdating.add(`pinv_done_${invoiceMsgId}`);

                try {
                    // Disable button to loading
                    const currentComponents = interaction.message.components.map(row => {
                        const newRow = ActionRowBuilder.from(row);
                        newRow.components.forEach(btn => btn.setDisabled(true));
                        return newRow;
                    });
                    await interaction.update({ components: currentComponents });
                    watchDoneButton(interaction.channel, invoiceMsgId, true); // tidak diselesaikan dalam 3 menit -> aktif lagi

                    // Langsung tampilkan Konfirmasi Yakin/Tidak (Bypass Pemilihan Tipe & Metode)
                    const typeNames = { 'community': 'Community', 'gamepass_after': 'Gamepass After', 'gamepass_before': 'Gamepass Before', 'gig': 'GIG', 'vilog': 'Vilog', 'robux_plus': 'Robux Plus' };
                    
                    const confirmRow = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`pinvf_confirm_yes_${typeValue}_${invoiceMsgId}`).setLabel('✅ Yakin').setStyle(ButtonStyle.Success),
                        new ButtonBuilder().setCustomId(`pinvf_cancel_${invoiceMsgId}`).setLabel('❌ Batal').setStyle(ButtonStyle.Danger)
                    );

                    const confirmEmbed = new EmbedBuilder().setColor(0xFEE75C).setTitle('⚠️ Konfirmasi Partner').setDescription(`Tipe Transaksi: **${typeNames[typeValue] || typeValue}**\n\nYakin selesaikan invoice ini?`);
                    await interaction.followUp({ embeds: [confirmEmbed], components: [confirmRow], flags: MessageFlags.Ephemeral });
                } catch (err) {
                    console.error("Partner Invoice Done error:", err);
                } finally {
                    isUpdating.delete(`pinv_done_${invoiceMsgId}`);
                }
                return;
            }
        }

        // --- FLOW EPHEMERAL PARTNER ---
        const lastUnderscoreIdx = customId.lastIndexOf('_');
        const invoiceMsgId = customId.substring(lastUnderscoreIdx + 1);

        // Helper: Menghidupkan kembali tombol utama partner invoice
        const reEnableDonePartner = async () => {
            isUpdating.delete(`pinv_done_${invoiceMsgId}`);
            stopDoneWatch(invoiceMsgId);
            try {
                await restoreDoneButton(interaction.channel, invoiceMsgId, true);
            } catch (e) {}
        };

        if (customId.startsWith('pinvf_cancel_') || customId.startsWith('pinvf_confirm_no_')) {
            await interaction.update({ content: '❌ Proses dibatalkan.', embeds: [], components: [] });
            await reEnableDonePartner(); // <--- MENGHIDUPKAN TOMBOL
            return;
        }

        // EKSEKUSI DATABASE & LOG (YAKIN)
        if (customId.startsWith('pinvf_confirm_yes_')) {
            const parts = customId.split('_');
            const typeValue = parts.slice(3, -1).join('_');
            
            await interaction.update({ content: '⏳ Memproses transaksi Partner...', embeds: [], components: [] });

            const fxKey = `pinv:${invoiceMsgId}`;
            let fxMoneyCounted = false;
            let fxHeld = false; // kunci invoice dipegang alur INI (hanya pemegang yang boleh melepas)
            try {
                const invoiceMsg = await interaction.channel.messages.fetch(invoiceMsgId);
                const invoiceEmbed = invoiceMsg.embeds[0];

                let targetUserId = null; let totalHarga = 0; let amountRobux = 0;
                
                if (invoiceEmbed && invoiceEmbed.fields) {
                    for (const field of invoiceEmbed.fields) {
                        if (field.name.includes('Pembeli') && field.value.includes('<@')) targetUserId = field.value.match(/<@(\d+)>/)[1];
                        if (field.name.includes('Total Bayar')) totalHarga = parseInt(field.value.replace(/[^\d]/g, ''));
                        if (field.name.includes('Jumlah Robux')) amountRobux = parseInt(field.value.replace(/[^\d]/g, ''));
                    }
                }

                if (!targetUserId || !totalHarga) { await interaction.editReply({ content: '❌ Gagal baca invoice (Pembeli / Total Bayar). Cek invoice-nya, lalu tekan Done lagi.' }); await reEnableDonePartner(); return; }

                // --- FITUR: kunci anti dobel + catatan transaksi ---
                if (FX) {
                    const fxLock = await FX.lockDone({
                        key: fxKey, source: 'partner', buyerId: targetUserId, amount: totalHarga, robux: amountRobux || null,
                        type: typeValue, category: typeValue, sumber: 'partner', channel: interaction.channel,
                        staffId: interaction.user.id, partnerId: interaction.user.id
                    }, { finalized: DONE_FINISHED.test(invoiceEmbed?.footer?.text || '') });
                    if (!fxLock?.go) {
                        fxMoneyCounted = true; // kunci TIDAK dihapus
                        await interaction.editReply({ content: fxLock?.stop || '❌ Transaksi belum dicatat. Coba Done lagi.' });
                        if (fxLock?.retry) await reEnableDonePartner();
                        return;
                    }
                    fxHeld = true;
                }

                // 1. UPDATE USER SPENDING (atomik)
                const userData = await addSpend(fxKey, targetUserId, totalHarga);
                fxMoneyCounted = true; // uang pembeli sudah bertambah -> jangan sampai bisa dihitung 2x

                // 2. UPDATE KEUANGAN PARTNER (atomik)
                await addPartnerIncome(fxKey, interaction.user.id, totalHarga);
                if (FX) await FX.finishDone(fxKey);

                const targetMember = await interaction.guild.members.fetch(targetUserId).catch(() => null);
                await updateSpenderRoles(targetMember, userData);
                scheduleLiveLeaderboardUpdate();

                // 3. EDIT INVOICE JADI HIJAU
                const doneEmbed = EmbedBuilder.from(invoiceEmbed).setColor(0x57F287).setFooter({ text: '✅ Partner Invoice Selesai' });
                await invoiceMsg.edit({ embeds: [doneEmbed], components: [] });

                // 4. KIRIM LOG PARTNER
                const partnerFinanceId = '1519075561396371647';
                let pembeliDisplay = `<@${targetUserId}>`;
                if (targetMember) pembeliDisplay += `\n(${targetMember.displayName})`;
                
                const typeNames = { 'community': 'Community', 'gamepass_after': 'Gamepass After', 'gamepass_before': 'Gamepass Before', 'gig': 'GIG', 'vilog': 'Vilog', 'robux_plus': 'Robux Plus' };

                const historyEmbed = new EmbedBuilder()
                    .setColor(0x57F287)
                    .setTitle('🤝 Uang Masuk Partner Dicatat!')
                    .addFields(
                        { name: '🧑‍💼 Partner', value: `<@${interaction.user.id}>\n(${interaction.user.displayName} • @${interaction.user.username})`, inline: true },
                        { name: '👤 Pembeli', value: pembeliDisplay, inline: true },
                        { name: '💰 Nominal', value: `**Rp ${formatRupiah(totalHarga)}**`, inline: true },
                        { name: '🛒 Kategori', value: `${typeNames[typeValue] || typeValue.toUpperCase()}`, inline: true }, // HANYA TIPE TRANSAKSI
                        { name: '📊 Total Spent Pembeli', value: `**Rp ${formatRupiah(userData.uangMasuk)}**`, inline: false }
                    )
                    .setTimestamp();

                try {
                    const financeChannel = await client.channels.fetch(partnerFinanceId);
                    if (financeChannel) await financeChannel.send({ embeds: [historyEmbed] });
                } catch (e) { console.error("Gagal kirim log partner:", e.message); }

                // 5. AUTO VOUCH
                const vouchDescriptions = { 'community': 'Robux Payout Instant', 'vilog': 'Robux Via Login', 'gamepass_after': 'Robux Gamepass After', 'gamepass_before': 'Robux Gamepass Before', 'gig': 'Robux Gift in-Game', 'robux_plus': 'Robux Via Send Username' };
                const vouchDesc = vouchDescriptions[typeValue] || 'Robux';
                const vouchTemplate = `+vouch robux <@${interaction.user.id}> ${amountRobux} ${vouchDesc}`;

                const separator = '──────────────────────────────';
                const autoVouchEmbed = new EmbedBuilder()
                    .setColor(0x57F287)
                    .setTitle('📥 Bantu Vouch! ')
                    .setDescription(`Silahkan Kirim Teks Vouch dibawah ini Ke Channel <#1488903383963406507> ya!\n${separator}\n**📱 Pengguna HP:** Tekan dan tahan teks vouch di paling bawah, Lalu pencet **Copy Text**. \n**💻 Pengguna PC:** Blok teks paling bawah lalu tekan **CTRL+C**.\n${separator}\n\n**👇 SALIN TEKS VOUCH DI BAWAH INI:**`);

                await interaction.channel.send({ embeds: [autoVouchEmbed] });
                await interaction.channel.send({ content: vouchTemplate });

                stopDoneWatch(invoiceMsgId);
                await interaction.editReply({ content: '✅ Transaksi Partner selesai!', components: [] });

                // [UBAH NAMA CHANNEL JADI -DONE]
                if (!interaction.channel.name.endsWith('-done')) {
                    interaction.channel.setName(`${interaction.channel.name}-done`).catch(e => console.log("Abaikan: Rate limit rename (Tambah done)"));
                }
                if (FX) FX.afterDone({ kind: 'partner', channel: interaction.channel, invoiceMessageId: invoiceMsgId, type: typeValue, buyerId: targetUserId, robux: amountRobux });

            } catch (err) {
                console.error("Partner Invoice error:", err?.stack || err);
                if (FX) FX.doneErrorAlarm(interaction.channel, err);
                const retryRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(customId).setLabel('🔁 Proses ulang').setStyle(ButtonStyle.Primary));
                await interaction.editReply({ content: '❌ Terjadi error sistem. Tekan **🔁 Proses ulang** di bawah atau **Done** lagi — aman, uang tidak akan terhitung dua kali.', components: [retryRow] }).catch(() => {});
                await reEnableDonePartner();
            } finally {
                isUpdating.delete(`pinv_done_${invoiceMsgId}`);
                if (FX && fxHeld) FX.releaseDone(fxKey);
            }
            return;
        }
    }
    
    if (!interaction.isChatInputCommand()) return;

    const command = interaction.commandName;

    // --- POST MENU LIVE STORE ---
    if (command === 'postmenu') {
        const allowedRolesMenu = ['1489612423521374309', '1489612221544665231'];
        const hasRoleMenu = interaction.member.roles.cache.some(role => allowedRolesMenu.includes(role.id));
        if (!hasRoleMenu) {
            return interaction.reply({ content: '❌ Sori, cuma Owner dan Handler yang bisa post menu.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const typeMenu = interaction.options.getString('type');

        let rate = 0;
        if (typeMenu !== 'howtoorder') {
            const rateData = await RobuxRate.findOne({ type: typeMenu }).lean();
            if (!rateData) return interaction.editReply({ content: `❌ Rate untuk ${typeMenu} belum diatur di database.` });
            rate = rateData.rate;
        }

        const embedMenu = buildMenuEmbed(typeMenu, rate);
        let componentsRow = [];

        // Buat Button Sesuai Tipe
        if (typeMenu === 'howtoorder') {
            const rbxE = '<:robux:1497884445494087752>';
            const giftE = '<:purplegift:1515114763842097175>';
            
            // Dibuat menjadi 3 baris (2 tombol per baris) agar HP tidak menumpuk ke bawah
            const row1 = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setLabel('Community').setEmoji(rbxE).setStyle(ButtonStyle.Link).setURL('https://discord.com/channels/1488782135887401104/1488894547852398602'),
                new ButtonBuilder().setLabel('Gempass').setEmoji(rbxE).setStyle(ButtonStyle.Link).setURL('https://discord.com/channels/1488782135887401104/1488894587673247774')
            );
            const row2 = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setLabel('Vilog').setEmoji(rbxE).setStyle(ButtonStyle.Link).setURL('https://discord.com/channels/1488782135887401104/1488894800735240202'),
                new ButtonBuilder().setLabel('Send Usn').setEmoji(rbxE).setStyle(ButtonStyle.Link).setURL('https://discord.com/channels/1488782135887401104/1490174072649416868')
            );
            const row3 = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setLabel('Gift In-Game').setEmoji(giftE).setStyle(ButtonStyle.Link).setURL('https://discord.com/channels/1488782135887401104/1488894888446660739'),
                new ButtonBuilder().setLabel('Stock').setEmoji('📦').setStyle(ButtonStyle.Link).setURL('https://discord.com/channels/1488782135887401104/1490149401254166618')
            );
            componentsRow = [row1, row2, row3];
        } else {
            const btnEmoji = typeMenu === 'gig' ? '<:purplegift:1515114763842097175>' : '<:robux:1497884445494087752>';
            componentsRow = [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setLabel('Buy Robux').setEmoji(btnEmoji).setStyle(ButtonStyle.Link).setURL('https://discord.com/channels/1488782135887401104/1488896466167795722')
            )];
        }

        const sentMsg = await interaction.channel.send({ embeds: [embedMenu], components: componentsRow });

        // Catat ke DB agar bisa diupdate otomatis
        let storeData = await Store.findOne({ storeId: 'VIBEBLOX_FINANCE' });
        if (!storeData) storeData = new Store({ storeId: 'VIBEBLOX_FINANCE' });
        
        // Bersihkan data lama jika ada yang rusak
        if (!storeData.menuMessages) storeData.menuMessages = [];
        storeData.menuMessages.push({ channelId: interaction.channel.id, messageId: sentMsg.id, type: typeMenu });
        
        // Simpan menggunakan markModified karena tipe datanya Array
        storeData.markModified('menuMessages');
        await storeData.save();

        return interaction.editReply({ content: '✅ Live Menu berhasil diposting!' });
    }
    
    // --- SETUP BOARD ---
    if (command === 'setupboard') {
        if (!interaction.member.permissions.has('Administrator')) {
            return interaction.reply({ content: '❌ Anda tidak memiliki izin Administrator.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const boardData = await generateLeaderboard(1);
        const sentMessage = await interaction.channel.send(boardData);

        let storeData = await Store.findOne({ storeId: 'VIBEBLOX_FINANCE' });
        if (!storeData) storeData = new Store({ storeId: 'VIBEBLOX_FINANCE' });

        storeData.leaderboardChannelId = interaction.channel.id;
        storeData.leaderboardMessageId = sentMessage.id;
        await storeData.save();

        return interaction.editReply({ content: '✅ Panel Leaderboard berhasil dipasang di channel ini!' });
    }

    // --- RESTOCK COUNTDOWN ---
    if (command === 'restock') {
        const allowedRolesRestock = ['1489612423521374309', '1489612221544665231', '1519076541055897670']; // Owner, Handler, Partner
        const hasRoleRestock = interaction.member.roles.cache.some(role => allowedRolesRestock.includes(role.id));
        if (!hasRoleRestock) {
            return interaction.reply({ content: '❌ Sori, command ini khusus Owner, Handler, dan Partner.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply();

        try {
            const rawAmount = interaction.options.getString('amount');
            const amount = parseAmount(rawAmount);
            if (isNaN(amount) || amount <= 0) {
                return interaction.editReply({ content: '❌ Nominal Robux tidak valid! Pastikan hanya memakai angka dan titik (contoh: 55.000).' });
            }

            const rawDate = interaction.options.getString('tanggal_masuk');
            const masukDate = parseRestockDate(rawDate);
            if (!masukDate) {
                return interaction.editReply({ content: '❌ Format tanggal salah/tidak ada! Gunakan format: `DD-MM-YYYY HH:MM` (contoh: `02-08-2026 17:00`).' });
            }

            const rawCommunity = interaction.options.getString('community');
            const communities = parseCommunityNumbers(rawCommunity);
            if (communities.length === 0) {
                const validNums = Object.keys(RESTOCK_COMMUNITIES).join(', ');
                return interaction.editReply({ content: `❌ Nomor community tidak valid! Nomor yang tersedia: ${validNums}. Contoh input: \`1,3\`.` });
            }

            // Restock READY = tanggal masuk + 5 hari, jam yang sama
            const arrivalTimestamp = new Date(masukDate.getTime() + (5 * 24 * 60 * 60 * 1000));

            const restockDoc = new Restock({
                channelId: interaction.channel.id,
                guildId: interaction.guild.id,
                amount,
                communities,
                arrivalTimestamp,
                createdBy: interaction.user.id,
                messageId: 'pending' // diisi sebentar lagi setelah pesan terkirim
            });

            const previewEmbed = buildRestockPendingEmbed(restockDoc);

            await interaction.editReply({
                content: '@everyone',
                embeds: [previewEmbed],
                allowedMentions: { parse: ['everyone'] }
            });
            const replyMessage = await interaction.fetchReply();

            restockDoc.messageId = replyMessage.id;
            await restockDoc.save();
            if (FX) FX.onRestockCreated(restockDoc, replyMessage); // tombol "Ingatkan Saya"
        } catch (err) {
            console.error('Gagal menjalankan /restock:', err);
            return interaction.editReply({ content: '❌ Waduh, gagal bikin restock countdown. Coba lagi ya (cek log kalau masih gagal).' }).catch(() => {});
        }

        return;
    }

    // --- QRIS ---
    if (command === 'qris') {
        const allowedRolesQris = ['1489612423521374309', '1489612221544665231'];
        const hasRoleQris = interaction.member.roles.cache.some(role => allowedRolesQris.includes(role.id));
        if (!hasRoleQris) {
            return interaction.reply({ content: '❌ Sori, cuma Owner dan Handler yang bisa pakai command ini.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply();

        // QRIS yang sedang aktif (DANA / ShopeePay), gambar dibuat bot dari kode QRIS asli
        const fxStatic = FX ? await FX.buildStaticQrisPayment() : null;
        if (fxStatic) return interaction.editReply(fxStatic);
        if (FX) return interaction.editReply({ content: '⏳ QRIS sedang dimuat (database lambat). Coba /qris lagi sebentar.' });

        const qrisEmbed = new EmbedBuilder()
            .setColor(0x4F4580)
            .setTitle('💳 Pembayaran QRIS VibeBlox')
            .setDescription('Silakan scan QRIS di bawah ini untuk melakukan pembayaran.')
            .setImage('https://cdn.discordapp.com/attachments/1500317839507062897/1549162963695444079/qr_ID1026513310379_15.09.26_1789418946_1789418947032.jpg?ex=6aa9b1f0&is=6aa86070&hm=dafc1f013d11eb285bb37728fa7551a10fca68da44cc07530fba82e43d0ad6cb&')
            .setFooter({ text: 'VibeBlox Payment' })
            .setTimestamp();

        return interaction.editReply({ embeds: [qrisEmbed] });
    }
    // --- BCA ---
    if (command === 'bca') {
        const allowedRolesBca = ['1489612423521374309', '1489612221544665231'];
        if (!interaction.member?.roles?.cache) {
            // Data member/role belum ke-cache penuh -> jangan crash, kasih tau user coba lagi
            return interaction.reply({ content: '❌ Gagal verifikasi role kamu, coba lagi ya.', flags: MessageFlags.Ephemeral }).catch(() => {});
        }
        const hasRoleBca = interaction.member.roles.cache.some(role => allowedRolesBca.includes(role.id));
        if (!hasRoleBca) {
            return interaction.reply({ content: '❌ Sori, cuma Owner dan Handler yang bisa pakai command ini.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply();

        const bcaEmbed = new EmbedBuilder()
            .setColor(0x003D79)
            .setTitle('🏦 Transfer Bank BCA VibeBlox')
            .addFields(
                { name: '👤 Atas Nama', value: '**Angel Vinny Vincentia Pelawi**', inline: false },
                { name: '🔢 Nomor Rekening', value: '**8205363625**', inline: false },
                { name: '🏦 Bank', value: '**BCA**', inline: false }
            )
            .setFooter({ text: 'VibeBlox Payment' })
            .setTimestamp();

        return interaction.editReply({ embeds: [bcaEmbed] });
    }

    // --- DANA ---
    if (command === 'dana') {
        const allowedRolesDana = ['1489612423521374309', '1489612221544665231'];
        const hasRoleDana = interaction.member.roles.cache.some(role => allowedRolesDana.includes(role.id));
        if (!hasRoleDana) {
            return interaction.reply({ content: '❌ Sori, cuma Owner dan Handler yang bisa pakai command ini.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply();

        const danaEmbed = new EmbedBuilder()
            .setColor(0x108EE9)
            .setTitle('💙 Pembayaran Dana VibeBlox')
            .addFields(
                { name: '👤 Atas Nama', value: '**Muhammad Ikhsan Fadillah**', inline: false },
                { name: '📱 Nomor Dana', value: '**08119931329**', inline: false },
                { name: '💳 Platform', value: '**Dana**', inline: false }
            )
            .setFooter({ text: 'VibeBlox Payment' })
            .setTimestamp();

        return interaction.editReply({ embeds: [danaEmbed] });
    }

    // --- GOPAY ---
    if (command === 'gopay') {
        const allowedRolesGopay = ['1489612423521374309', '1489612221544665231'];
        const hasRoleGopay = interaction.member.roles.cache.some(role => allowedRolesGopay.includes(role.id));
        if (!hasRoleGopay) {
            return interaction.reply({ content: '❌ Sori, cuma Owner dan Handler yang bisa pakai command ini.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply();

        const gopayEmbed = new EmbedBuilder()
            .setColor(0x00AED6)
            .setTitle('💚 Pembayaran GoPay VibeBlox')
            .addFields(
                { name: '👤 Atas Nama', value: '**Muhammad Ikhsan Fadillah**', inline: false },
                { name: '📱 Nomor GoPay', value: '**08119931329**', inline: false },
                { name: '💳 Platform', value: '**GoPay**', inline: false }
            )
            .setFooter({ text: 'VibeBlox Payment' })
            .setTimestamp();

        return interaction.editReply({ embeds: [gopayEmbed] });
    }

    // --- OMEN PAYMENT (PARTNER) ---
    if (command === 'omen') {
        const allowedRolesOmen = ['1489612423521374309', '1489612221544665231', '1519076541055897670'];
        const hasRoleOmen = interaction.member.roles.cache.some(role => allowedRolesOmen.includes(role.id));
        if (!hasRoleOmen) {
            return interaction.reply({ content: '❌ Sori, command ini hanya untuk Owner, Handler, atau Partner.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply();
        
        const omenEmbed = new EmbedBuilder()
            .setColor(0xFFA500)
            .setTitle('💳 Pembayaran QRIS Omen')
            .setDescription('Silakan scan QRIS di bawah ini untuk melakukan pembayaran.')
            .setImage('https://cdn.discordapp.com/attachments/1500317839507062897/1519107554628866222/1782216403987.png?ex=6a3c5aa8&is=6a3b0928&hm=ecb4cbd02fa9f76838f2df9726a5facb4b83dc2c204e67922991046266a1dcca&')
            .setFooter({ text: 'Omen Partner Payment' })
            .setTimestamp();

        return interaction.editReply({ embeds: [omenEmbed] });
    }
    // --- VOUCH TEMPLATE (Ephemeral - hanya terlihat oleh pengguna) ---
    if (command === 'vouch') {
        const allowedRolesVouch = ['1489612423521374309', '1489612221544665231'];
        const hasRoleVouch = interaction.member.roles.cache.some(role => allowedRolesVouch.includes(role.id));
        if (!hasRoleVouch) {
            return interaction.reply({ content: '❌ Sori, cuma Owner dan Handler yang bisa pakai command ini.', flags: MessageFlags.Ephemeral });
        }

        return interaction.reply({
            content: '+vouch robux @axel 3000 Robux Payout Instant',
            flags: MessageFlags.Ephemeral
        });
    }

   // --- FORM TEMPLATE UNTUK TICKET ---
    if (command === 'form') {
        const allowedRolesForm = ['1489612423521374309', '1489612221544665231', '1519076541055897670']; // Owner, Handler, Partner
        const hasRoleForm = interaction.member.roles.cache.some(role => allowedRolesForm.includes(role.id));
        if (!hasRoleForm) {
            return interaction.reply({ content: '❌ Sori, command ini hanya untuk staf.', flags: MessageFlags.Ephemeral });
        }

        // 1. Respon instan agar command tidak "Gagal" di mata Discord
        await interaction.reply({ content: '✅ Form telah dikirim.', flags: MessageFlags.Ephemeral });
        
        const separator = '──────────────────────────────';
        const formEmbed = new EmbedBuilder()
            .setColor(0x4F4580)
            .setTitle('🛒 PENJELASAN METODE PENGIRIMAN:')
            .setDescription(`\n\n\n• **Robux Via Community**: Instant, tanpa potongan, syarat wajib sudah Join Ketiga Community selama 14 hari.\n\n• **Robux Via Gamepass**: Sistem After Tax (terima bersih), pending 5 Hari.\n\n• **Robux Via Login**: Instant via login untuk top up, proses 5-15 menit.\n\n• **Robux Send Username**: Instant via Send Username Plus, tanpa pending.\n\n• **Gift In-Game**: Khusus Gift item/gamepass langsung di dalam Map.\n\n${separator}\n\n👇 **SILAHKAN ISI FORM DIBAWAH:**`);
        const formTemplate = `Keperluan: Buy/Support/Middleman
Robux Via: 
Username Roblox: 
Jumlah Robux: `;

        // Mengirim Embed
        await interaction.channel.send({ embeds: [formEmbed] });

        // Mengirim Template dalam Code Block agar mudah di-copy dan tidak mengganggu visual
        await interaction.channel.send({ content: formTemplate });
        return;
    }

// --- CEK ELIGIBLE (ANTREAN OTOMATIS, CACHING & DYNAMIC EMBED) ---
    if (command === 'cek-eligible') {
        // 0. LARANGAN CHANNEL — tidak boleh dipakai di channel chit-chat
        const chitChatChannelId = '1488782137149624442';
        const botCmdChannelId = '1504349336559947818';
        if (interaction.channel.id === chitChatChannelId) {
            return interaction.reply({ content: `❌ Command ini tidak bisa dipakai di sini. Silakan gunakan di <#${botCmdChannelId}>.`, flags: MessageFlags.Ephemeral });
        }

        const targetUsername = interaction.options.getString('username').trim();
        const cacheKey = targetUsername.toLowerCase();

        // 1. CACHE: username yang baru saja dicek langsung dijawab (tanpa antre, tanpa menyentuh akun dummy)
        const cachedData = eligibilityCache.get(cacheKey);
        if (cachedData) {
            if (Date.now() - cachedData.timestamp < (cachedData.ttl || 3600000)) {
                const cachedEmbed = EmbedBuilder.from(cachedData.embed)
                    .setFooter({ text: 'Roblox Eligibility Checker • (Data Cached)' });
                return interaction.reply({ embeds: [cachedEmbed] });
            }
            eligibilityCache.delete(cacheKey);
        }

        // 2. MASUK ANTREAN — menggantikan pesan "tunggu X detik" & "mohon antre".
        //    Pelanggan cukup 1x ketik command, hasilnya muncul otomatis saat gilirannya tiba.
        await enqueueCustomerCheck({
            interaction,
            kind: 'elig',
            label: targetUsername,
            dedupeKey: `elig:${cacheKey}`,
            cooldownKey: `elig_${interaction.user.id}`,
            cooldownMs: 5000, // jeda 5 detik antar pengecekan dari orang yang sama (keamanan akun dummy dijaga antrean global)
            run: () => runEligibilityCheck(targetUsername, cacheKey)
        });
        return;
    }

    // --- CEK TRANSAKSI PAYOUT (ANTREAN OTOMATIS) ---
    if (command === 'cek-transaksi') {
        const targetUsername = interaction.options.getString('username').trim();
        const cacheKey = `tx_${targetUsername.toLowerCase()}`;

        // CACHE 15 menit — username yang sama langsung dijawab tanpa antre
        const cached = transaksiCache.get(cacheKey);
        if (cached) {
            if (Date.now() - cached.timestamp < 900000) {
                const cachedEmbed = EmbedBuilder.from(cached.embed).setFooter({ text: 'Roblox Transaction Checker • (Data Cached)' });
                return interaction.reply({ embeds: [cachedEmbed] });
            }
            transaksiCache.delete(cacheKey);
        }

        // ANTREAN BERSAMA /cek-eligible — akun dummy tidak pernah dipakai 2 proses bersamaan
        const requesterTag = interaction.user.tag;
        await enqueueCustomerCheck({
            interaction,
            kind: 'tx',
            label: targetUsername,
            dedupeKey: `tx:${targetUsername.toLowerCase()}`,
            cooldownKey: `tx_${interaction.user.id}`,
            cooldownMs: 20000, // jeda 20 detik (cek transaksi jauh lebih berat: bisa ratusan request)
            run: () => runTransactionCheck(targetUsername, cacheKey, requesterTag)
        });
        return;
    }
    
       if (command === 'linkcommunity') {
        const allowedRolesLinkCommunity = ['1489612423521374309', '1489612221544665231', '1519076541055897670']; // Owner, Handler, Partner
        const hasRoleLinkCommunity = interaction.member.roles.cache.some(role => allowedRolesLinkCommunity.includes(role.id));
        if (!hasRoleLinkCommunity) {
            return interaction.reply({ content: '❌ Sori, command ini khusus Owner, Handler, dan Partner.', flags: MessageFlags.Ephemeral });
        }

        if (linkCommunityActive) {
            return interaction.reply({ content: '⏳ Command ini sedang digunakan oleh user lain. Coba lagi nanti.', flags: MessageFlags.Ephemeral });
        }
        linkCommunityActive = true;

        await interaction.deferReply();

        await interaction.editReply({
            content: '**Link Grup Komunitas:**\nKomunitas 1:\nhttps://www.roblox.com/communities/1064667246/BEJIRLAH-Community\n\nKomunitas 2:\nhttps://www.roblox.com/id/communities/1108229986/Vandamoy\n\nKomunitas 3:\nhttps://www.roblox.com/communities/653724099/Maycomn\n\nKomunitas 4:\nhttps://www.roblox.com/id/communities/617301345/VibeBlox-Community\n\nKomunitas 5:\nhttps://www.roblox.com/id/communities/1080653338/LemonY-Studio\n\n',
            flags: MessageFlags.SuppressEmbeds
        });
        linkCommunityActive = false;
        return;
    }

// --- ROBUX CALCULATOR ---
        if (command === 'robux') {
        await interaction.deferReply();

        const type = interaction.options.getString('type');
        const amount = interaction.options.getInteger('amount');

        if (amount <= 0) {
            return interaction.editReply({ content: '❌ Jumlah Robux harus lebih dari 0!' });
        }

        const rateData = await RobuxRate.findOne({ type }).lean();
        if (!rateData) {
            return interaction.editReply({ content: '❌ Rate untuk tipe ini belum diatur. Hubungi admin.' });
        }

        const typeNames = {
            'community': 'Community',
            'gamepass_after': 'Gamepass After',
            'gamepass_before': 'Gamepass Before',
            'gig': 'GIG',
            'vilog': 'Vilog',
            'robux_plus': 'Robux Plus'
        };

        let totalHarga = 0;
        let detailCalc = '';

        if (type === 'vilog') {
            if (amount % 500 !== 0) {
                return interaction.editReply({ content: '❌ Untuk tipe **Vilog**, jumlah Robux harus kelipatan **500**!\n*(Contoh: 500, 1000, 1500, 2000, ...)*' });
            }
            const kelipatan = amount / 500;
            totalHarga = kelipatan * rateData.rate;
            const parts = [];
            for (let i = 0; i < kelipatan; i++) {
                parts.push(`Rp ${formatRupiah(rateData.rate)}`);
            }
            detailCalc = `${kelipatan}x Rp ${formatRupiah(rateData.rate)} (per 500 Robux)\n= ${parts.join(' + ')}`;
        } else {
            totalHarga = rateData.rate * amount;
            detailCalc = `Rp ${formatRupiah(rateData.rate)} × ${formatRupiah(amount)} Robux`;
        }

        const robuxEmbed = new EmbedBuilder()
            .setColor(0x4F4580)
            .setTitle('🧮 Kalkulator Robux VibeBlox')
            .addFields(
                { name: '📦 Tipe', value: `**${typeNames[type]}**`, inline: true },
                { name: '<:robux:1497884445494087752> Jumlah Robux', value: `**${formatRupiah(amount)} R$**`, inline: true },
                { name: '\u200B', value: '───────────────────────', inline: false },
                { name: '📝 Perhitungan', value: detailCalc, inline: false },
                { name: '💰 Total Harga', value: `**Rp ${formatRupiah(totalHarga)}**`, inline: false }
            )
            .setFooter({ text: 'VibeBlox Robux Calculator' })
            .setTimestamp();

        return interaction.editReply({ embeds: [robuxEmbed] });
    }

    // --- HARGA ROBUX (UPDATE RATE & AUTO SYNC MENU) ---
    if (command === 'hargarobux') {
        const allowedRolesHarga = ['1489612423521374309', '1489612221544665231'];
        const hasRoleHarga = interaction.member.roles.cache.some(role => allowedRolesHarga.includes(role.id));
        if (!hasRoleHarga) return interaction.reply({ content: '❌ Sori, cuma Owner dan Handler yang bisa pakai command ini.', flags: MessageFlags.Ephemeral });
        
        await interaction.deferReply();

        const type = interaction.options.getString('type');
        const newRate = interaction.options.getInteger('rate');
        if (newRate <= 0) return interaction.editReply({ content: '❌ Rate harus lebih dari 0!' });

        const typeNames = { 'community': 'Community', 'gamepass_after': 'Gamepass After', 'gamepass_before': 'Gamepass Before', 'gig': 'GIG', 'vilog': 'Vilog', 'robux_plus': 'Robux Plus' };
        
        const oldData = await RobuxRate.findOne({ type }).lean();
        const oldRate = oldData ? oldData.rate : 0;

        await RobuxRate.findOneAndUpdate({ type }, { rate: newRate }, { upsert: true });

        // --- SISTEM AUTO UPDATE LIVE MENU (EVENT-DRIVEN: 0 BEBAN SERVER) ---
        let storeData = await Store.findOne({ storeId: 'VIBEBLOX_FINANCE' });
        let updatedCount = 0;

        if (storeData && storeData.menuMessages && storeData.menuMessages.length > 0) {
            const validMessages = [];
            for (const menu of storeData.menuMessages) {
                if (menu.type === type) {
                    try {
                        const channel = await client.channels.fetch(menu.channelId);
                        const msg = await channel.messages.fetch(menu.messageId);
                        
                        const newEmbed = buildMenuEmbed(type, newRate);
                        await msg.edit({ embeds: [newEmbed] });
                        
                        updatedCount++;
                        validMessages.push(menu); 
                    } catch (e) {
                        // Abaikan jika pesan dihapus manual di Discord
                    }
                } else {
                    validMessages.push(menu); 
                }
            }
            
            storeData.menuMessages = validMessages;
            storeData.markModified('menuMessages');
            await storeData.save();
        }

        let rateDescription = type === 'vilog' ? `Rp ${formatRupiah(oldRate)} → **Rp ${formatRupiah(newRate)}** /500 Robux` : `Rp ${formatRupiah(oldRate)} → **Rp ${formatRupiah(newRate)}** /1 Robux`;

        const updateEmbed = new EmbedBuilder().setColor(0x57F287).setTitle('✅ Rate Harga Robux Diperbarui!').addFields({ name: '📦 Tipe', value: `**${typeNames[type]}**`, inline: true }, { name: '💱 Perubahan Rate', value: rateDescription, inline: false }, { name: '🔄 Live Menu Sync', value: `Berhasil mengupdate **${updatedCount}** post menu di server.`, inline: false }).setFooter({ text: 'VibeBlox Rate Manager' }).setTimestamp();
        
        return interaction.editReply({ embeds: [updateEmbed] });
    }

    // ==================================================
    // --- COMMAND: PARTNER SUMMARY ---
    // ==================================================
    if (command === 'partnersummary') {
        const allowedRoles = ['1489612423521374309', '1489612221544665231', '1519076541055897670'];
        const hasRole = interaction.member.roles.cache.some(r => allowedRoles.includes(r.id));
        if (!hasRole) {
            return interaction.reply({ content: '❌ Anda tidak memiliki izin melihat summary partner.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply();

        const partners = await Partner.find({ totalUangMasuk: { $gt: 0 } }).sort({ totalUangMasuk: -1 }).lean();
        
        let totalSeluruhPartner = 0;
        let listText = '';

        for (let i = 0; i < partners.length; i++) {
            const p = partners[i];
            totalSeluruhPartner += p.totalUangMasuk;
            
            let namaPartner = "Unknown";
            let displayPartner = "Unknown";
            try {
                const fetched = await client.users.fetch(p.partnerId);
                namaPartner = fetched.username;
                displayPartner = fetched.displayName || fetched.username;
            } catch(e) {}

            listText += `**${i+1}. ${displayPartner}** (@${namaPartner})\nTotal Pemasukan: **Rp ${formatRupiah(p.totalUangMasuk)}**\n\n`;
        }

        if (listText === '') listText = '_Belum ada data transaksi partner._';

        const summaryEmbed = new EmbedBuilder()
            .setColor(0xFFA500)
            .setTitle('📊 Laporan Keuangan Partner Vibeblox')
            .addFields(
                { name: '🟢 Total Pemasukan Keseluruhan', value: `**Rp ${formatRupiah(totalSeluruhPartner)}**`, inline: false },
                { name: '\u200B', value: '───────────────────────', inline: false },
                { name: '👥 Statistik Individu Partner', value: listText, inline: false }
            )
            .setFooter({ text: 'Data Keuangan Partner VibeBlox' })
            .setTimestamp();

        return interaction.editReply({ embeds: [summaryEmbed] });
    }

    // ==================================================
    // --- COMMAND: PRE-ORDER ---
    // ==================================================
    if (command === 'pre-order') {
        const allowedRolesPO = ['1489612423521374309', '1489612221544665231']; // Owner, Handler
        const hasRolePO = interaction.member.roles.cache.some(role => allowedRolesPO.includes(role.id));
        if (!hasRolePO) {
            return interaction.reply({ content: '❌ Sori, cuma Owner dan Handler yang bisa pakai command ini.', flags: MessageFlags.Ephemeral });
        }

        // Wajib dipakai di dalam channel ticket, sama seperti /invoice
        const allowedTicketCategoriesPO = TICKET_CATEGORY_IDS; 
        if (!allowedTicketCategoriesPO.includes(interaction.channel.parentId)) {
            return interaction.reply({ content: '❌ Perintah pre-order hanya bisa digunakan di dalam channel Ticket!', flags: MessageFlags.Ephemeral });
        }

        if (/-po(?=-|$)/.test(interaction.channel.name)) { // juga "-po-ver" / "-po-done"
            return interaction.reply({ content: '⚠️ Channel ini **sudah** ditandai Pre-Order.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply(); // cegah interaction expired (>3 detik) kalau proses rename lambat

        // "-po" disisipkan SEBELUM penanda -ver/-done (urutan tetap: ...-po-ver-done)
        const newNamePO = interaction.channel.name.replace(/((?:-ver)?(?:-done)?)$/, '-po$1');

        try {
            await interaction.channel.setName(newNamePO);
            await interaction.editReply({ content: `✅ Channel ditandai sebagai **Pre-Order** — nama diganti jadi \`${newNamePO}\`.` });
        } catch (err) {
            console.log('Abaikan/Info: Gagal rename channel (Tambah -po), kemungkinan kena rate limit Discord (maks 2x rename/10 menit).', err.message);
            await interaction.editReply({ content: '⚠️ Gagal ganti nama channel — kemungkinan kena rate limit Discord (channel cuma boleh di-rename maks 2x per 10 menit). Coba lagi sebentar.' });
        }
        return;
    }

    // ==================================================
    // --- COMMAND: EDIT FORM TIKET ---
    // ==================================================
    if (command === 'editform') {
        const allowedRolesEditForm = ['1489612423521374309', '1489612221544665231', '1519076541055897670']; // Owner, Handler, Partner
        if (!interaction.member.roles.cache.some(r => allowedRolesEditForm.includes(r.id))) {
            return interaction.reply({ content: '❌ Command ini khusus Owner, Handler, dan Partner.', flags: MessageFlags.Ephemeral });
        }

        const allowedCategoriesEditForm = TICKET_CATEGORY_IDS;
        if (!allowedCategoriesEditForm.includes(interaction.channel.parentId)) {
            return interaction.reply({ content: '❌ Command ini cuma bisa dipakai di dalam channel tiket!', flags: MessageFlags.Ephemeral });
        }

        const newUsername = interaction.options.getString('username');
        const newRobux = interaction.options.getInteger('robux');

        if (!newUsername && newRobux === null) {
            return interaction.reply({ content: '❌ Isi minimal salah satu: `username` atau `robux`.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const editFormRun = async () => {
        try {
            const messages = await interaction.channel.messages.fetch({ limit: 5, after: interaction.channel.id });
            const formMsg = messages.find(m => m.author.id === client.user.id && m.embeds[0]?.title?.startsWith('🎫 Order Tiket'));

            if (!formMsg) {
                return interaction.editReply({ content: '❌ Form tiket tidak ditemukan di channel ini (bukan channel tiket, atau form-nya sudah dihapus).' });
            }

            const oldEmbed = formMsg.embeds[0];
            let usernameFound = false, robuxFound = false;
            const fields = oldEmbed.fields.map(f => {
                if (newUsername && f.name.includes('Username Roblox')) {
                    usernameFound = true;
                    return { name: f.name, value: `\`${newUsername}\``, inline: f.inline };
                }
                if (newRobux !== null && f.name.includes('Jumlah Robux')) {
                    robuxFound = true;
                    return { name: f.name, value: `**${newRobux} R$**`, inline: f.inline };
                }
                return f;
            });

            if (newUsername && !usernameFound) {
                return interaction.editReply({ content: '❌ Field "Username Roblox" tidak ditemukan di form tiket ini (tipe tiket ini mungkin tidak punya field tersebut).' });
            }
            if (newRobux !== null && !robuxFound) {
                return interaction.editReply({ content: '❌ Field "Jumlah Robux" tidak ditemukan di form tiket ini (tipe tiket ini mungkin tidak punya field tersebut).' });
            }

            const newEmbed = EmbedBuilder.from(oldEmbed).setFields(fields);
            await formMsg.edit({ embeds: [newEmbed] });

            if (FX) FX.onFormEdited(interaction.channel, { username: newUsername, robux: newRobux }); // draft invoice & cek eligible ikut diperbarui

            const changes = [];
            if (newUsername) changes.push(`Username Roblox → \`${newUsername}\``);
            if (newRobux !== null) changes.push(`Jumlah Robux → **${newRobux} R$**`);

            return interaction.editReply({ content: `✅ Form tiket berhasil diupdate:\n${changes.join('\n')}` });
        } catch (err) {
            console.error('Gagal editform:', err.message);
            return interaction.editReply({ content: '❌ Gagal update form tiket. Coba lagi.' });
        }
        };
        return FX ? FX.formLock(interaction.channel.id, editFormRun) : editFormRun();
    }

    // ==================================================
    // --- COMMAND: PANEL STOCK ---
    // ==================================================
    if (command === 'panelstock') {
        const roleVibeOwner = '1489612423521374309'; // Owner
        if (!interaction.member.roles.cache.has(roleVibeOwner)) {
            return interaction.reply({ content: '❌ Command ini khusus role Vibe Owner.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply();

        // Hapus panel lama + semua pesan lanjutannya (biar cuma 1 panel aktif, tidak ada yang tertinggal double-update)
        try {
            const oldPanel = await PanelStock.findOne();
            if (oldPanel) {
                try {
                    const oldChannel = await client.channels.fetch(oldPanel.channelId).catch(() => null);
                    if (oldChannel) {
                        await oldChannel.messages.delete(oldPanel.messageId).catch(() => {});
                        for (const id of (oldPanel.extraMessageIds || [])) {
                            await oldChannel.messages.delete(id).catch(() => {});
                        }
                    }
                } catch (e) {}
                await PanelStock.deleteMany({});
            }
        } catch (e) {
            console.error('Gagal bersihkan panel stock lama:', e.message);
        }

        const pages = await buildPanelStockPages();
        await interaction.editReply({ embeds: [pages[0]] });
        const panelMsg = await interaction.fetchReply();

        await PanelStock.create({
            messageId: panelMsg.id,
            channelId: interaction.channel.id,
            guildId: interaction.guild.id,
            extraMessageIds: []
        });

        // Kalau tiket banyak, pesan lanjutan dibuat otomatis oleh update berikutnya
        if (pages.length > 1) schedulePanelStockUpdate();
        return;
    }
    
    // ==================================================
    // --- COMMAND: INVOICE (UTAMA) ---
    // ==================================================
    if (command === 'invoice') {
        const allowedRolesInvoice = ['1489612423521374309', '1489612221544665231'];
        const hasRoleInvoice = interaction.member.roles.cache.some(role => allowedRolesInvoice.includes(role.id));
        if (!hasRoleInvoice) {
            return interaction.reply({ content: '❌ Sori, cuma Owner dan Handler yang bisa pakai command ini.', flags: MessageFlags.Ephemeral });
        }

        // [VALIDASI TICKET CATEGORY & RENAME LOGIC]
        const allowedTicketCategories = TICKET_CATEGORY_IDS; // ID Kategori Utama, Backup & Backup 2
        if (!allowedTicketCategories.includes(interaction.channel.parentId)) {
            return interaction.reply({ content: '❌ Perintah invoice hanya bisa digunakan di dalam channel Ticket!', flags: MessageFlags.Ephemeral });
        }

        {
            // invoice baru: lepas "-done" & "-ver" (belum selesai / belum diverifikasi) -> cukup 1x ganti nama
            const newName = interaction.channel.name.replace(/-done$/, '').replace(/-ver(?=-|$)/, '');
            if (FX) { try { FX.bayar.holdVer(interaction.channel.id); } catch (e) {} } // invoice baru: jangan "-ver" sebelum datanya tersimpan
            if (newName !== interaction.channel.name) interaction.channel.setName(newName).catch(err => console.log('Abaikan: Rate limit rename (Hapus done/ver)'));
        }

        await interaction.deferReply();

        const target = interaction.options.getUser('user');
        const type = interaction.options.getString('type');
        const amount = interaction.options.getInteger('amount');

        if (amount <= 0) {
            return interaction.editReply({ content: '❌ Jumlah Robux harus lebih dari 0!' });
        }

        const rateData = await RobuxRate.findOne({ type }).lean();
        if (!rateData) {
            return interaction.editReply({ content: '❌ Rate untuk tipe ini belum diatur.' });
        }

        const typeNames = { 'community': 'Community', 'gamepass_after': 'Gamepass After', 'gamepass_before': 'Gamepass Before', 'gig': 'GIG', 'vilog': 'Vilog', 'robux_plus': 'Robux Plus' };

        let totalHarga = 0;
        let detailCalc = '';

        if (type === 'vilog') {
            if (amount % 500 !== 0) {
                return interaction.editReply({ content: '❌ Untuk tipe **Vilog**, jumlah Robux harus kelipatan **500**!' });
            }
            const kelipatan = amount / 500;
            totalHarga = kelipatan * rateData.rate;
            detailCalc = `${kelipatan}x Rp ${formatRupiah(rateData.rate)} (per 500 Robux)`;
        } else {
            totalHarga = rateData.rate * amount;
            detailCalc = `Rp ${formatRupiah(rateData.rate)} × ${formatRupiah(amount)} Robux`;
        }

        const invoiceEmbed = new EmbedBuilder()
            .setColor(0xFF0000)
            .setTitle('🧾 Invoice VibeBlox')
            .addFields(
                { name: '👤 Pembeli', value: `<@${target.id}>`, inline: true },
                { name: '📦 Tipe', value: `**${typeNames[type]}**`, inline: true },
                { name: '<:robux:1497884445494087752> Jumlah Robux', value: `**${formatRupiah(amount)} R$**`, inline: true },
                { name: '📝 Perhitungan', value: detailCalc, inline: false },
                { name: '💰 Total Bayar', value: `**Rp ${formatRupiah(totalHarga)}**`, inline: false }
            )
            .setFooter({ text: '⏳ Belum Selesai • VibeBlox Invoice' })
            .setTimestamp();

        // Ambil ID pesan invoice DULU (pesan "VibeBlox is thinking..." dari deferReply),
        // lalu embed + tombol dikirim SEKALIGUS dalam 1 edit -> tidak ada lagi invoice tanpa tombol.
        let invoiceMsgId;
        try {
            invoiceMsgId = (await discordRetry(() => interaction.fetchReply())).id;
        } catch (e) {
            console.error('Gagal ambil ID pesan invoice:', e.message);
            await interaction.deleteReply().catch(() => {});
            return interaction.followUp({ content: '❌ Invoice gagal dibuat karena gangguan koneksi Discord. Silakan jalankan `/invoice` lagi.', flags: MessageFlags.Ephemeral }).catch(() => {});
        }

        const row1 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`inv_bca_${invoiceMsgId}`).setLabel('BCA').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`inv_qris_${invoiceMsgId}`).setLabel('QRIS').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`inv_dana_${invoiceMsgId}`).setLabel('DANA').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`inv_gopay_${invoiceMsgId}`).setLabel('GOPAY').setStyle(ButtonStyle.Secondary)
        );
        const row2 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`inv_cancel_${invoiceMsgId}`).setLabel('❌ Close').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`inv_done_${type}_${invoiceMsgId}`).setLabel('✅ Done').setStyle(ButtonStyle.Success),
            ...(FX ? [FX.paidButton(invoiceMsgId)] : []), // FITUR: tandai pembayaran sudah dicek (tanpa Done)
            ...(FX && type === 'community' ? [FX.planButton(invoiceMsgId)] : []) // FITUR: rencana payout sebelum kirim Robux
        );

        // --- FITUR: kode unik di Total Bayar + data pembayaran (antrean verifikasi, QRIS bernominal) ---
        if (FX) {
            const fxPay = await FX.prepareInvoice({ messageId: invoiceMsgId, channel: interaction.channel, buyerId: target.id, type, robux: amount, price: totalHarga });
            FX.applyKodeToEmbed(invoiceEmbed, totalHarga, fxPay.kode);
        }

        const invoiceSent = await sendInvoiceMessage(interaction, invoiceMsgId, { embeds: [invoiceEmbed], components: [row1, row2] }, '/invoice');
        if (!invoiceSent) { if (FX) FX.releaseInvoice(invoiceMsgId); return; } // gagal total -> pesan sudah dihapus & staf sudah diberi tahu, jangan dicatat ke panel
        autoCloseDisarm(interaction.channel.id, 'ada invoice baru').catch(() => {}); // AUTO-CLOSE: ada transaksi baru
        // TAG PEMBELI: dikirim sebagai pesan BARU (mention di pesan yang di-edit tidak memberi notifikasi)
        interaction.channel.send({
            content: `🔔 <@${target.id}> invoice kamu sudah dibuat! Silakan cek detail di atas & lakukan pembayaran sesuai **Total Bayar**.`,
            reply: { messageReference: invoiceMsgId, failIfNotExists: false },
            allowedMentions: { users: [target.id], repliedUser: false }
        }).catch(e => console.error('Gagal tag pembeli invoice:', e.message));

        // --- PANEL STOCK: catat invoice ini kalau tipenya Community ---
        if (type === 'community') {
            try {
                await InvoiceTracker.create({
                    messageId: invoiceMsgId,
                    channelId: interaction.channel.id,
                    channelName: interaction.channel.name,
                    amount: amount,
                    createdBy: interaction.user.id
                });
                schedulePanelStockUpdate();
            } catch (e) {
                console.error('Gagal catat InvoiceTracker:', e.message);
            }
        }

        // --- FITUR: tandai draft terpakai + peringatan stok (hanya terlihat staf) ---
        if (FX) {
            const fxWarn = await FX.afterMainInvoice({ channel: interaction.channel, messageId: invoiceMsgId, type, robux: amount });
            if (fxWarn) interaction.followUp({ content: fxWarn, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
        return;
    }

    // ==================================================
    // --- COMMAND: PARTNER INVOICE ---
    // ==================================================
    if (command === 'partnerinvoice') {
        const rolePartnerId = '1519076541055897670';
        if (!interaction.member.roles.cache.has(rolePartnerId)) {
            return interaction.reply({ content: '❌ Sori, cuma role Partner yang bisa bikin invoice ini.', flags: MessageFlags.Ephemeral });
        }
        
        // [VALIDASI TICKET CATEGORY & RENAME LOGIC]
        const allowedTicketCategories = TICKET_CATEGORY_IDS; // ID Kategori Utama, Backup & Backup 2
        if (!allowedTicketCategories.includes(interaction.channel.parentId)) {
            return interaction.reply({ content: '❌ Perintah invoice hanya bisa digunakan di dalam channel Ticket!', flags: MessageFlags.Ephemeral });
        }

        {
            // invoice baru: lepas "-done" & "-ver" (belum selesai / belum diverifikasi) -> cukup 1x ganti nama
            const newName = interaction.channel.name.replace(/-done$/, '').replace(/-ver(?=-|$)/, '');
            if (FX) { try { FX.bayar.holdVer(interaction.channel.id); } catch (e) {} } // invoice baru: jangan "-ver" sebelum datanya tersimpan
            if (newName !== interaction.channel.name) interaction.channel.setName(newName).catch(err => console.log('Abaikan: Rate limit rename (Hapus done/ver)'));
        }

        await interaction.deferReply();

        const target = interaction.options.getUser('user');
        const type = interaction.options.getString('type');
        const amount = interaction.options.getInteger('amount');

        if (amount <= 0) return interaction.editReply({ content: '❌ Jumlah Robux harus lebih dari 0!' });

        const rateData = await RobuxRate.findOne({ type }).lean();
        if (!rateData) return interaction.editReply({ content: '❌ Rate belum diatur.' });

        const typeNames = { 'community': 'Community', 'gamepass_after': 'Gamepass After', 'gamepass_before': 'Gamepass Before', 'gig': 'GIG', 'vilog': 'Vilog', 'robux_plus': 'Robux Plus' };

        let totalHarga = 0; let detailCalc = '';
        if (type === 'vilog') {
            if (amount % 500 !== 0) return interaction.editReply({ content: '❌ Vilog harus kelipatan 500!' });
            const kelipatan = amount / 500;
            totalHarga = kelipatan * rateData.rate;
            detailCalc = `${kelipatan}x Rp ${formatRupiah(rateData.rate)}`;
        } else {
            totalHarga = rateData.rate * amount;
            detailCalc = `Rp ${formatRupiah(rateData.rate)} × ${formatRupiah(amount)} R$`;
        }

        const invoiceEmbed = new EmbedBuilder()
            .setColor(0xFFA500) 
            .setTitle('🧾 Partner Invoice VibeBlox')
            .addFields(
                { name: '👤 Pembeli', value: `<@${target.id}>`, inline: true },
                { name: '🧑‍💼 Partner', value: `<@${interaction.user.id}>`, inline: true },
                { name: '📦 Tipe', value: `**${typeNames[type]}**`, inline: true },
                { name: '<:robux:1497884445494087752> Jumlah Robux', value: `**${formatRupiah(amount)} R$**`, inline: true },
                { name: '📝 Perhitungan', value: detailCalc, inline: false },
                { name: '💰 Total Bayar', value: `**Rp ${formatRupiah(totalHarga)}**`, inline: false }
            )
            .setFooter({ text: '⏳ Menunggu Konfirmasi Partner' })
            .setTimestamp();

        // Ambil ID pesan DULU, lalu embed + tombol dikirim SEKALIGUS dalam 1 edit -> tidak ada lagi invoice tanpa tombol.
        let msgId;
        try {
            msgId = (await discordRetry(() => interaction.fetchReply())).id;
        } catch (e) {
            console.error('Gagal ambil ID pesan partner invoice:', e.message);
            await interaction.deleteReply().catch(() => {});
            return interaction.followUp({ content: '❌ Invoice gagal dibuat karena gangguan koneksi Discord. Silakan jalankan `/partnerinvoice` lagi.', flags: MessageFlags.Ephemeral }).catch(() => {});
        }

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`pinv_cancel_${msgId}`).setLabel('❌ Cancel').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`pinv_done_${type}_${msgId}`).setLabel('✅ Done').setStyle(ButtonStyle.Success)
        );

        if (await sendInvoiceMessage(interaction, msgId, { embeds: [invoiceEmbed], components: [row] }, '/partnerinvoice')) {
            autoCloseDisarm(interaction.channel.id, 'ada invoice partner baru').catch(() => {}); // AUTO-CLOSE: ada transaksi baru

            // TAG PEMBELI: dikirim sebagai pesan BARU (mention di pesan yang di-edit tidak memberi notifikasi)
            interaction.channel.send({
                content: `🔔 <@${target.id}> invoice kamu dari Partner <@${interaction.user.id}> sudah dibuat! Silakan cek detail di atas & lakukan pembayaran sesuai **Total Bayar**.`,
                reply: { messageReference: msgId, failIfNotExists: false },
                allowedMentions: { users: [target.id], repliedUser: false }
            }).catch(e => console.error('Gagal tag pembeli partner invoice:', e.message));
        }
        return;
    }

    // ==================================================
    // --- SECURITY FILTER UNTUK COMMAND KEUANGAN ---
    // ==================================================
    const allowedChannels = ['1489665490770067678', '1519075561396371647', '1544599293451833444'];
    if (!allowedChannels.includes(interaction.channel.id)) {
        return interaction.reply({ content: '❌ Command ini hanya bisa digunakan di channel Finance.', flags: MessageFlags.Ephemeral });
    }

    const allowedRoles = ['1489612423521374309', '1489612221544665231'];
    const hasRole = interaction.member.roles.cache.some(role => allowedRoles.includes(role.id));
    if (!hasRole) {
        return interaction.reply({ content: '❌ Sori, cuma Owner dan Handler yang bisa pakai command ini.', flags: MessageFlags.Ephemeral });
    }

    try {
        let storeData = await Store.findOne({ storeId: 'VIBEBLOX_FINANCE' });
        if (!storeData) storeData = new Store({ storeId: 'VIBEBLOX_FINANCE' });

        // --- ANONYMOUS & UNANONYMOUS ---
        if (command === 'anonymous' || command === 'unanonymous') {
            const target = interaction.options.getUser('user');

            let userData = await User.findOne({ userId: target.id });
            if (!userData) userData = new User({ userId: target.id });

            userData.isAnonymous = (command === 'anonymous');
            await userData.save();

            const targetMember = await interaction.guild.members.fetch(target.id).catch(() => null);
            await updateSpenderRoles(targetMember, userData);
            scheduleLiveLeaderboardUpdate();

            const msgText = command === 'anonymous'
                ? `🥷 **Berhasil!** Akun ${target.username} disembunyikan menjadi **Anonymous** di Leaderboard.`
                : `👁️ **Berhasil!** Akun ${target.username} ditampilkan kembali di Leaderboard.`;
            return interaction.reply({ content: msgText });
        }

        // --- ADD / MIN UANG MASUK ---
        else if (command === 'adduangmasuk' || command === 'minuangmasuk') {
            const target = interaction.options.getUser('user');
            const rawAmount = interaction.options.getString('amount');
            const amount = parseAmount(rawAmount);
            const sumber = interaction.options.getString('sumber'); 
            const kategori = interaction.options.getString('keterangan') || 'Tidak ada kategori';

            if (isNaN(amount) || amount <= 0) {
                return interaction.reply({ content: '❌ Nominal tidak valid! Pastikan hanya menggunakan angka dan titik (contoh: 50.000).', flags: MessageFlags.Ephemeral });
            }

            let userData = await User.findOne({ userId: target.id });
            if (!userData) userData = new User({ userId: target.id });

            let embed;

            if (command === 'adduangmasuk') {
                userData.uangMasuk += amount;

                if (sumber === 'utama') {
                    storeData.totalUangMasuk += amount;
                } else if (sumber === 'partner') {
                    let partnerData = await Partner.findOne({ partnerId: interaction.user.id });
                    if (!partnerData) partnerData = new Partner({ partnerId: interaction.user.id });
                    partnerData.totalUangMasuk += amount;
                    await partnerData.save();
                }

                embed = new EmbedBuilder()
                    .setColor(0x57F287)
                    .setTitle(`✅ Uang Masuk Dicatat! (${sumber === 'utama' ? 'Store Utama' : 'Partner'})`)
                    .addFields(
                        { name: '👤 Pembeli', value: target.username, inline: true },
                        { name: '💰 Nominal', value: `**Rp ${formatRupiah(amount)}**`, inline: true },
                        { name: '🛒 Kategori', value: kategori, inline: true },
                        { name: '📊 Total spent user', value: `**Rp ${formatRupiah(userData.uangMasuk)}**`, inline: false }
                    )
                    .setTimestamp();
            } 
            else {
                const bisaDikurangUser = Math.min(userData.uangMasuk, amount);
                userData.uangMasuk = Math.max(0, userData.uangMasuk - amount);

                if (sumber === 'utama') {
                    const bisaDikurangStore = Math.min(storeData.totalUangMasuk, amount);
                    storeData.totalUangMasuk = Math.max(0, storeData.totalUangMasuk - bisaDikurangStore);
                } else if (sumber === 'partner') {
                    let partnerData = await Partner.findOne({ partnerId: interaction.user.id });
                    if (partnerData) {
                        const bisaDikurangPartner = Math.min(partnerData.totalUangMasuk, amount);
                        partnerData.totalUangMasuk = Math.max(0, partnerData.totalUangMasuk - bisaDikurangPartner);
                        await partnerData.save();
                    }
                }

                embed = new EmbedBuilder()
                    .setColor(0xFEE75C)
                    .setTitle(`📉 Revisi Uang Masuk (${sumber === 'utama' ? 'Store Utama' : 'Partner'})`)
                    .addFields(
                        { name: '👤 Pembeli', value: target.username, inline: true },
                        { name: '🔻 Dikurangi', value: `**Rp ${formatRupiah(amount)}**`, inline: true },
                        { name: '📊 Total spent user', value: `**Rp ${formatRupiah(userData.uangMasuk)}**`, inline: false }
                    )
                    .setTimestamp();
            }

            await userData.save();
            await storeData.save();
            if (FX) FX.recordManual({ id: interaction.id, add: command === 'adduangmasuk', target, amount, sumber, keterangan: interaction.options.getString('keterangan'), staffId: interaction.user.id });

            const targetMember = await interaction.guild.members.fetch(target.id).catch(() => null);
            await updateSpenderRoles(targetMember, userData);
            scheduleLiveLeaderboardUpdate();

            return interaction.reply({ embeds: [embed] });
        }

        // --- ADD / MIN UANG KELUAR ---
        else if (command === 'adduangkeluar' || command === 'minuangkeluar') {
            const rawAmount = interaction.options.getString('amount');
            const amount = parseAmount(rawAmount);
            const keterangan = interaction.options.getString('keterangan') || 'Restock / Modal Toko';

            if (isNaN(amount) || amount <= 0) {
                return interaction.reply({ content: '❌ Nominal tidak valid! Pastikan hanya menggunakan angka dan titik (contoh: 150.000).', flags: MessageFlags.Ephemeral });
            }

            let embed;

            if (command === 'adduangkeluar') {
                storeData.totalUangKeluar += amount;

                embed = new EmbedBuilder()
                    .setColor(0xFF0026)
                    .setTitle('💸 Pengeluaran Toko Dicatat!')
                    .addFields(
                        { name: '💰 Nominal', value: `**Rp ${formatRupiah(amount)}**`, inline: true },
                        { name: '📝 Keterangan', value: keterangan, inline: true },
                        { name: '📊 Total pengeluaran', value: `**Rp ${formatRupiah(storeData.totalUangKeluar)}**`, inline: false }
                    )
                    .setTimestamp();
            } else {
                storeData.totalUangKeluar = Math.max(0, storeData.totalUangKeluar - amount);

                embed = new EmbedBuilder()
                    .setColor(0xFEE75C)
                    .setTitle('📉 Revisi Pengeluaran Toko')
                    .addFields(
                        { name: '🔻 Dikurangi', value: `**Rp ${formatRupiah(amount)}**`, inline: true },
                        { name: '📝 Keterangan', value: keterangan, inline: true },
                        { name: '📊 Total pengeluaran', value: `**Rp ${formatRupiah(storeData.totalUangKeluar)}**`, inline: false }
                    )
                    .setTimestamp();
            }

            await storeData.save();
            if (FX) FX.recordExpense({ id: interaction.id, add: command === 'adduangkeluar', amount, keterangan, staffId: interaction.user.id });
            return interaction.reply({ embeds: [embed] });
        }

        // --- SUMMARY ---
        else if (command === 'summary') {
            const income = storeData.totalUangMasuk;
            const expense = storeData.totalUangKeluar;
            const profit = income - expense;

            let profitLine = '';

            if (profit > 0) {
                profitLine = `📈 **+Rp ${formatRupiah(profit)}** (PROFIT)`;
            } else if (profit < 0) {
                profitLine = `📉 **-Rp ${formatRupiah(Math.abs(profit))}** (MINUS)`;
            } else {
                profitLine = `⚖️ **Rp 0** (BREAK EVEN)`;
            }

            const summaryEmbed = new EmbedBuilder()
                .setColor(0xFFFFFF)
                .setTitle('📊 Laporan Keuangan Vibeblox')
                .addFields(
                    { name: '🟢 Total Pemasukan', value: `**Rp ${formatRupiah(income)}**`, inline: true },
                    { name: '🔴 Total Pengeluaran', value: `**Rp ${formatRupiah(expense)}**`, inline: true },
                    { name: '\u200B', value: '───────────────────────', inline: false },
                    { name: '💵 Profit / Loss', value: profitLine, inline: false }
                )
                .setFooter({ text: 'Data Keuangan Internal Store' })
                .setTimestamp();

            return interaction.reply({ embeds: [summaryEmbed] });
        }

    } catch (err) {
        console.error(err);
        if (!interaction.replied && !interaction.deferred) {
            return interaction.reply({ content: '❌ Waduh, database-nya lagi ngambek nih.', flags: MessageFlags.Ephemeral });
        }
    }
});

// =====================================================================
// === FITUR OTOMATIS BARU (folder fitur/) — dipasang setelah semua fungsi di atas siap ===
// =====================================================================
FX = setupFitur({
    client,
    models: { User, Store, RobuxRate, Partner, TicketConfig, Ticket, Restock, InvoiceTracker, PanelStock, TicketVouch, Transaction, BotState, InvoiceRecord, PayoutPlan, StockReminder, DailyStat, InvoiceDraft },
    h: {
        axios, discordRetry, rbxRun, rbxIsPaused, RESTOCK_COMMUNITIES, TICKET_CATEGORY_IDS,
        getPanelFunds: () => panelFunds, getPendingCache: () => pendingCache,
        schedulePanelStockUpdate, autoCloseDisarm, acWithLock, acIsInvoiceMessage, closeTicketWithTranscript, buildRestockPendingEmbed,
        readyStockSnapshot, refreshTicketPanel,
        hasActiveInvoice: async (channelId) => !!(await InvoiceTracker.findOne({ channelId }).lean().catch(() => null))
    }
});
if (process.env.VB_TEST_EXPOSE) global.__FX = FX; // khusus tes otomatis (tidak aktif di bot)
client.on('interactionCreate', (interaction) => { if (FX.owns(interaction) && !dbDownGuard(interaction)) FX.handleInteraction(interaction); });
client.once('ready', () => { FX.start(mongoose).catch(e => console.error('[FITUR] Gagal start:', e.message)); });

// === GLOBAL ERROR HANDLER ===
// Mencegah SATU error kecil (misal gagal fetch member) mematikan SELURUH bot.
// Tanpa ini, sejak Node.js v15+, unhandled promise rejection = proses mati total.
process.on('unhandledRejection', (reason) => {
    console.error('Unhandled Rejection:', reason);
    try { FX?.health.processError(reason); } catch (e) { /* abaikan */ }
});
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
    try { FX?.health.processError(err); } catch (e) { /* abaikan */ }
});

client.login(process.env.TOKEN);

const express = require('express');
const app = express();
const port = process.env.PORT || 3000;

app.get('/', (req, res) => res.send('Bot VibeBlox lagi nongkrong 24/7 nih!'));
app.listen(port);
