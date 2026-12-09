// Chế độ chạy của bot, chọn bằng biến môi trường BOT_PROFILE:
//   drew    : bot Drew Store  = auto buy + bxh + sold + auto react legit (mặc định KHÔNG đếm số legit)
//   cartone : bot Zin Yeah Store (profile cũ tên Cartone) = auto buy + bxh + sold + auto react legit (mặc định ĐẾM số legit)
//   (2 bot có cùng tính năng, chỉ khác: giá trị MẶC ĐỊNH của đếm legit, tên thương hiệu. Dữ liệu bxh / khách tách riêng theo server.)
//   full    : (mặc định) giống bản cũ, đủ mọi tính năng, mặc định đếm legit
// Cả 3 chế độ đều bật / tắt đếm legit được bằng /config legit_dem (lưu riêng từng server); legitDefault chỉ là giá trị khi server CHƯA chỉnh lệnh.
// Mỗi bot chạy 1 service riêng với DISCORD_TOKEN / CLIENT_ID / MONGODB_DB riêng.

const FEATURES = {
    // autobuy: BUY, ticket, Confirm, kho acc, QR, role mốc, nhắc vouch, /skin...
    // dangAnh: lệnh /dang_anh (bot Drew không có)
    // sold   : gõ "sold", /set_kenhsold, .taokenh / .xoakenh (quản lý kênh bán hàng)
    // bxh    : .bxh, /leaderboard, .done, /done (ghi doanh thu + bảng xếp hạng)
    // legit  : auto react kênh "+1 legit"
    full:    { autobuy: true,  sold: true, bxh: true,  legit: true, dangAnh: true, legitDefault: true,  name: 'Drew AutoBuy', brand: 'Drew Store' },
    // ticketPingRole: role được xem + bị ping mỗi khi tạo ticket (card và panel)
    drew:    { autobuy: true,  sold: true, bxh: true,  legit: true, dangAnh: false, legitDefault: false, name: 'Drew AutoBuy', brand: 'Drew Store', ticketPingRole: '1492165813053034546' },
    cartone: { autobuy: true,  sold: true, bxh: true,  legit: true, dangAnh: true, legitDefault: true,  name: 'Zin Yeah Store', brand: 'Zin Yeah Store' }
};

// Lệnh slash theo tính năng. 'common' = bot nào cũng có.
const COMMAND_FEATURE = {
    config: 'common', emoji: 'common', bot_avatar: 'common', staff: 'common', owner: 'common', sticky: 'common',
    set_kenhsold: 'sold', taokenh: 'sold', xoakenh: 'sold',
    leaderboard: 'bxh', done: 'bxh',
    add_acc: 'autobuy', stock: 'autobuy', test_stock: 'autobuy', set_qr: 'autobuy', restock: 'autobuy', skin: 'autobuy', dang_anh: 'dangAnh', moc_role: 'autobuy', payos: 'autobuy'
};

const FALLBACK = 'drew';   // repo Drew: thiếu / sai BOT_PROFILE thì chạy chế độ drew

function resolveName(raw) {
    const n = String(raw || '').trim().toLowerCase();
    return FEATURES[n] ? n : FALLBACK;
}

// Đọc lại mỗi lần gọi để test đổi được process.env.BOT_PROFILE
function current() {
    const id = resolveName(process.env.BOT_PROFILE);
    return { id, ...FEATURES[id] };
}

const has = (feature) => feature === 'common' || Boolean(current()[feature]);
const commandEnabled = (name) => has(COMMAND_FEATURE[name] || 'common');
const brand = () => current().brand;

// Giá trị mặc định của đếm legit khi server chưa dùng /config legit_dem (drew: tắt, cartone / full: bật)
const defaultLegitCount = () => Boolean(current().legitDefault);

// Role được xem + ping mỗi khi tạo ticket (chỉ bot Drew). Chỉ trả về khi role có trong server.
function ticketPingRole(guild) {
    const id = String(current().ticketPingRole || '').trim();
    if (!/^\d{17,20}$/.test(id)) return null;
    if (guild?.roles?.cache && !guild.roles.cache.has(id)) return null;
    return id;
}

// Chỉ phục vụ các server này (ALLOWED_GUILD_IDS = "id1,id2"). Để trống = mọi server bot có mặt.
function allowedGuilds() {
    return String(process.env.ALLOWED_GUILD_IDS || '').split(/[\s,]+/).filter(x => /^\d{17,20}$/.test(x));
}
function guildAllowed(guildId) {
    const list = allowedGuilds();
    return !list.length || list.includes(String(guildId));
}

module.exports = { FEATURES, COMMAND_FEATURE, current, has, commandEnabled, brand, defaultLegitCount, ticketPingRole, allowedGuilds, guildAllowed, resolveName };
