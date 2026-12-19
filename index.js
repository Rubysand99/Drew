require('dotenv').config({ path: process.env.ENV_FILE || '.env' });   // chạy nhiều bot trên 1 VPS: mỗi bot 1 file env (ENV_FILE=.env.cartone)
const fs = require('fs');
const path = require('path');
const {
    Client,
    GatewayIntentBits,
    Collection,
    REST,
    Routes,
    Events,
    ChannelType,
    PermissionFlagsBits,
    OverwriteType,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    AttachmentBuilder
} = require('discord.js');

const db = require('./utils/db');
const C = require('./utils/constants');
const cardGif = require('./utils/cardGif');
const { parsePrice: cardRendererParsePrice } = require('./utils/cardRenderer');
const { parseAmount, formatVND } = require('./utils/money');
const { parseAccountForm, maskEmail } = require('./utils/accountForm');
const { isValidSnowflake, isOwnerId, checkStaffOrOwner } = require('./utils/permissions');
const { generateTransferMemo, buildVietQRUrl, prepareQrImage } = require('./utils/vietqr');
const { buildCardRow } = require('./utils/cardButtons');
const emojis = require('./utils/emojis');
const { sendTranscript } = require('./utils/transcript');
const { stickyCache } = require('./utils/cache');
const { buildHelpEmbed } = require('./utils/help');
const profile = require('./utils/profile');
const { parseBxhText } = require('./utils/bxhImport');
const { syncBotVersion } = require('./utils/version');
const { announceUpdate } = require('./utils/updateNotice');
const { isPanelButton, buildPanelPayload, handlePanelButton } = require('./utils/panel');
const { buildLeaderboardPayload, refreshLeaderboardMessage, rememberLeaderboardMessage } = require('./commands/leaderboard');
const { processDone } = require('./commands/done');
const payos = require('./utils/payos');
const payosCommand = require('./commands/payos');
const { cfg, setGuildResolver, legitChannelFor, getExtraOwners, isLegitEnabled, isLegitChannel, getLegitChannelMap } = require('./utils/runtime');
const { loadConfig, setLegitChannel } = require('./utils/config');
const { scheduleLegitRename, isLegitMessage } = require('./utils/legit');
const { log, errInfo, hint, trace } = require('./utils/logger');
const { reportDeliveryProblem, isDmClosed } = require('./utils/deliveryAlert');
const { parseSetQr } = require('./utils/prefixSetQr');
const qrRequests = require('./utils/qrRequests');
const milestones = require('./utils/milestones');
const { diagnoseGuild, formatDiagnosis, resolveLegitChannel } = require('./utils/diagnostics');
const { buildCategoryPicker, isCategoryPicker, handleCategoryPick, deleteChannel, parseChannelId } = require('./utils/channelManager');
const { moveToSoldCategory } = require('./utils/soldMove');
const { rewardAfterDone, rewardLines, moneyEmoji } = require('./utils/doneRewards');

const EPHEMERAL = MessageFlags.Ephemeral;

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions
    ]
});

client.commands = new Collection();
const commandsJson = [];

const commandsPath = path.join(__dirname, 'commands');
const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));

for (const file of commandFiles) {
    const command = require(path.join(commandsPath, file));
    if ('data' in command && 'execute' in command && profile.commandEnabled(command.data.name)) {
        client.commands.set(command.data.name, command);
        commandsJson.push(command.data.toJSON());
    }
}

// ==========================================
// HÀM TIỆN ÍCH
// ==========================================
function formatRef(val, placeholder) {
    if (!val || !String(val).trim()) return placeholder;
    const str = String(val).trim();
    if (/^\d{17,20}$/.test(str)) return `<#${str}>`;
    return str;
}

// Kênh để khách check legit / vouch (đọc từ .env, không còn gán cứng ID trong code)
function vouchChannelRef(guild) {
    return formatRef(cfg('KENH_VOUCH', guild) || legitChannelFor(guild?.id || guild) || cfg('AUTOREACTER_VOUCH', guild), '');
}

function soldEmbedDescription(guild) {
    const ref = vouchChannelRef(guild);
    return `## Acc đã được bán${ref ? ` check ${ref}` : ''} ${emojis.text('offline', guild?.id || guild)}`;
}

// Đổi tên kênh ở nền (Discord giới hạn 2 lần đổi tên / 10 phút, không để nó chặn luồng chính)
function renameInBackground(channel, name) {
    if (!channel || !name || channel.name === name) return;
    channel.setName(name).catch(err =>
        log.warn('KENH', 'Không đổi được tên kênh', { channelId: channel.id, tu: channel.name, thanh: name, ...errInfo(err), goiy: hint(err) || 'Thiếu quyền Manage Channels, hoặc bị Discord giới hạn đổi tên 2 lần / 10 phút' }));
}
const toPendingName = (name) => name.replace(/✅/gu, '⌛');
const toAvailableName = (name) => name.replace(/⌛/gu, '✅');
function toSoldName(name) {
    if (name.startsWith('❌')) return name;
    if (/^[✅⌛]/u.test(name)) return name.replace(/^[✅⌛]/u, '❌');
    if (/[✅⌛]/u.test(name)) return name.replace(/[✅⌛]/gu, '❌');
    return `❌-${name}`;
}

async function getSoldCategoryId(guild) {
    const id = cfg('SOLD_CATEGORY_ID', guild);
    return id && isValidSnowflake(id) ? id : null;
}

// Trả về false nếu chắc chắn kênh đã bị xóa (mã 10003), true nếu còn hoặc không chắc
async function channelExists(id) {
    try {
        await client.channels.fetch(id);
        return true;
    } catch (err) {
        return err?.code !== 10003;
    }
}

// ==========================================
// CARD BÁN: NÚT BẤM + TÊN KÊNH
// ==========================================
async function fetchCardMessage(cardChannelId, cardMessageId) {
    if (!cardChannelId) return { channel: null, message: null };
    const channel = await client.channels.fetch(cardChannelId).catch(() => null);
    const message = channel && cardMessageId
        ? await channel.messages.fetch(cardMessageId).catch(() => null)
        : null;
    return { channel, message };
}

async function setCardState(cardChannelId, cardMessageId, state, username) {
    const { channel, message } = await fetchCardMessage(cardChannelId, cardMessageId);
    if (message) await message.edit({ components: [buildCardRow(state, username, channel?.guildId)] }).catch(() => null);
    return channel;
}

async function restoreAvailableCard(account, ticket) {
    const cardChannelId = ticket?.cardChannelId || account?.cardChannelId;
    const cardMessageId = ticket?.cardMessageId || account?.cardMessageId;
    const username = account?.username || ticket?.username;
    if (!cardChannelId || !username) return;
    try {
        const channel = await setCardState(cardChannelId, cardMessageId, 'available', username);
        if (channel?.name?.includes('⌛')) renameInBackground(channel, toAvailableName(channel.name));
    } catch (err) {
        console.error('[LỖI KHÔI PHỤC CARD]:', err);
    }
}

// ==========================================
// HỦY / ĐÓNG TICKET
// ==========================================
// Xóa ticket khỏi DB; nếu đơn chưa được xác nhận thì trả tài khoản về AVAILABLE
async function handleCancelTicket(channelId) {
    const ticket = await db.deleteTicket(channelId);
    if (!ticket) return false;
    if (ticket.confirmed) return true;   // đã bán rồi: không khôi phục
    if (ticket.payos && ticket.payos.state === 'pending') cancelPayosLink(ticket).catch(() => null);

    const username = ticket.usernameLower || String(ticket.username || '').toLowerCase();
    if (!username) return true;

    const released = await db.releaseAccount(username);
    if (released) {
        const account = await db.getAccount(username);
        await restoreAvailableCard(account, ticket);
    }
    return true;
}

async function closeTicketChannel(channel, closedBy, delayMs = C.CLOSE_DELAY_MS, note = '') {
    await sendTranscript(client, channel, {
        closedBy,
        note: note || (closedBy ? '' : '(tự động đóng sau khi khách legit)')
    }).catch(err => console.error('[LỖI TRANSCRIPT]:', err.message));
    await handleCancelTicket(channel.id);
    setTimeout(() => channel.delete().catch(() => null), delayMs);
}

// ==========================================
// GIAO THÔNG TIN TÀI KHOẢN QUA DM
// ==========================================
// Acc đăng không có username có mã nội bộ nonxxxxxx: hiển thị là NON, không coi mã đó là username thật
const NON_KEY_RE = /^non[0-9a-f]{6}$/;
const displayUsername = (name) => (NON_KEY_RE.test(String(name || '')) ? 'NON' : String(name || 'N/A'));

// Ảnh stock (GIF) của 1 acc, dùng chung cho DM giao acc và bill. Nhớ tạm vài phút để 1 đơn chỉ render 1 lần.
const accountCardCache = new Map();
async function renderAccountCard(account, fallback = {}) {
    const username = displayUsername(account?.username || fallback.username);
    const price = account?.price || fallback.price || '';
    const rank = account?.rank || 'NON';
    const capes = account?.capes || '';
    const key = [username, price, rank, capes].join('|');
    const hit = accountCardCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.card;
    try {
        const card = await cardGif.renderStockCard({
            username, price, rank, capes,
            botName: client.user?.displayName || client.user?.username || 'BOT',
            botAvatarUrl: client.user?.displayAvatarURL?.({ extension: 'png', size: 128 }) || null
        });
        if (!card?.buffer) return null;
        accountCardCache.set(key, { at: Date.now(), card });
        while (accountCardCache.size > 20) accountCardCache.delete(accountCardCache.keys().next().value);
        return card;
    } catch (err) {
        console.error('[LỖI ẢNH STOCK]:', err.message);
        return null;
    }
}

// Nút link tới các kênh hướng dẫn (theo mẫu): TOS, Secure, Sec 2FA, Tránh Lock. Kênh chưa đặt thì bỏ nút đó.
function buildGuideButtons(guild) {
    const gid = guild?.id;
    const id = (...keys) => keys.map(k => String(cfg(k, guild) || '').trim()).find(v => /^\d{17,20}$/.test(v)) || '';
    const defs = [
        ['TOS', '❗', id('BILL_KENH_DIEUKHOAN')],
        ['Secure', '🔐', id('BILL_KENH_DOITHONGTIN', 'KENH_YOUTUBE')],
        ['Sec 2FA', '🔑', id('BILL_KENH_2FA', 'KENH_2FA')],
        ['Tránh Lock', '⚠️', id('KENH_LOCK')]
    ].filter(d => d[2] && gid);
    if (!defs.length) return [];
    return [new ActionRowBuilder().addComponents(defs.map(([label, emoji, ch]) =>
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setEmoji(emoji).setURL(`https://discord.com/channels/${gid}/${ch}`)))];
}

// ctx: { sellerName, sellerId, buyerName, priceText, imageName } (đều tuỳ chọn)
function buildCredentialsEmbed(account, creds, guild, ctx = {}) {
    const vouchRef = formatRef(cfg('KENH_VOUCH', guild), '') || vouchChannelRef(guild) || 'kênh vouch';
    const targetUsername = displayUsername(account?.username);
    const hasRealName = targetUsername !== 'NON';
    const v = (x) => `\`${String(x ?? '').trim() || 'NON'}\``;
    const capes = account?.capes && account.capes.trim() ? account.capes.trim() : 'NON';
    const legitLine = `+1 legit ${ctx.sellerId ? `<@${ctx.sellerId}>` : '@seller'} ${ctx.priceText && ctx.priceText !== 'N/A' ? `${ctx.priceText} ` : ''}${hasRealName ? targetUsername : ''}`.trim();

    return new EmbedBuilder()
        .setTitle(`🧿 THÔNG TIN TÀI KHOẢN: ${targetUsername} 🧿`)
        .setColor('#00FF00')
        .setDescription(
            `🪪 **Username:** ${v(hasRealName ? targetUsername : 'NON')}\n` +
            `🏅 **Rank:** ${v(account?.rank)}\n` +
            `🧣 **Capes:** ${v(capes)}\n\n` +
            `📧 **Primary Email:** ${v(creds.primaryEmail)}\n` +
            `🔑 **Recovery Code:** ${v(creds.recoveryCode)}\n` +
            `🛡️ **Security Email:** ${v(creds.securityEmail)}\n` +
            `🔒 **Password:** ${v(creds.password)}\n` +
            `🗝️ **Secret Key:** ${v(creds.secretKey)}\n\n` +
            `🟢 Hãy legit ở ${vouchRef} đây để được bảo hành\n` +
            `\`${legitLine}\``
        )
        .addFields(
            { name: '🧑‍💼 Seller', value: ctx.sellerName || 'N/A', inline: true },
            { name: '👤 Buyer', value: ctx.buyerName || 'N/A', inline: true },
            { name: '💰 Đơn giá', value: ctx.priceText || 'N/A', inline: true }
        )
        .setFooter({ text: `${profile.brand()} • Cảm ơn bạn đã tin tưởng và ủng hộ!`, iconURL: guild?.iconURL() || undefined })
        .setTimestamp()
        .setImage(ctx.imageName ? `attachment://${ctx.imageName}` : null);
}

// out: (tuỳ chọn) object để nhận lỗi gốc ở out.error, giúp báo đúng lý do khi gửi thất bại
// ticket: (tuỳ chọn) để ghi seller / buyer / đơn giá vào embed
async function sendCredentialsDM(user, account, creds, guild, out = {}, ticket = null) {
    if (!user || !creds) return false;
    try {
        const sellerId = ticket?.sellerId || account?.sellerId;
        const sellerUser = sellerId ? await client.users.fetch(sellerId).catch(() => null) : null;
        const card = await renderAccountCard(account, { username: ticket?.username, price: ticket?.price });
        const priceNum = cardRendererParsePrice(account?.price || ticket?.price);
        const ctx = {
            sellerId: sellerUser?.id || sellerId || null,
            sellerName: sellerUser ? (sellerUser.displayName || sellerUser.username) : (sellerId ? `<@${sellerId}>` : 'N/A'),
            buyerName: user.displayName || user.username || 'N/A',
            priceText: (account?.price || ticket?.price) ? cardGif.vnd(priceNum) : 'N/A',
            imageName: card?.name
        };
        await user.send({
            content: `Cảm ơn bạn đã mua tài khoản tại **${profile.brand()}**! Dưới đây là thông tin tài khoản của bạn:`,
            embeds: [buildCredentialsEmbed(account, creds, guild, ctx)],
            components: buildGuideButtons(guild),
            files: card ? [new AttachmentBuilder(card.buffer, { name: card.name })] : []
        });
        return true;
    } catch (err) {
        out.error = err;
        return false;
    }
}

// ==========================================
// payOS: kênh riêng từng seller, bot tự kiểm tra thanh toán và tự giao acc
// ==========================================
// Khóa của seller (lưu mã hóa). Riêng đơn của Owner: nếu Owner chưa cài thì dùng PAYOS_CLIENT_ID / PAYOS_API_KEY / PAYOS_CHECKSUM_KEY trong .env
async function payosCredsFor(sellerId) {
    if (!sellerId) return null;
    const own = await db.getPayosChannel(sellerId);
    if (own) return own;
    const ownerId = process.env.OWNER_ID;
    const { PAYOS_CLIENT_ID: clientId, PAYOS_API_KEY: apiKey, PAYOS_CHECKSUM_KEY: checksumKey } = process.env;
    if (isValidSnowflake(ownerId) && String(sellerId) === ownerId.trim() && clientId && apiKey && checksumKey) {
        return { clientId: clientId.trim(), apiKey: apiKey.trim(), checksumKey: checksumKey.trim() };
    }
    return null;
}

async function cancelPayosLink(ticket) {
    const creds = await payosCredsFor(ticket.payos?.sellerId);
    if (!creds) return;
    await payos.cancelPaymentLink(creds, ticket.payos.orderCode).catch(err => log.warn('PAYOS', 'Không hủy được link payOS', { orderCode: ticket.payos.orderCode, loi: err.message }));
}

// Giả lập "bấm Confirm" để dùng lại đúng luồng giao acc của handleConfirm (khóa nguyên tử, DM, doanh thu, SOLD, nhắc legit)
function autoConfirmInteraction(channel, ticket) {
    return {
        autoConfirm: true,
        channelId: channel.id, channel, guild: channel.guild || client.guilds?.cache?.get(db.currentGuildId()), member: null,
        user: { id: ticket.sellerId || process.env.OWNER_ID },
        deferReply: async () => null,
        reply: async (o) => channel.send(o).catch(() => null),
        editReply: async (o) => {
            if (String(o?.content || '').includes('đã được xác nhận trước đó')) return null;   // instance khác đã xử lý
            return channel.send(o).catch(() => null);
        }
    };
}

// Đếm số lần liên tiếp hỏi payOS lỗi theo từng ticket: lỗi kéo dài thì báo 1 lần trong ticket để staff biết mà Confirm tay
const PAYOS_FAIL_ALERT_AFTER = Math.max(3, parseInt(process.env.PAYOS_FAIL_ALERT_AFTER, 10) || 12);
const payosFailures = new Map();   // ticketId -> { n, alerted }

async function checkPayosTicket(t) {
    const creds = await payosCredsFor(t.payos.sellerId);
    if (!creds) return;   // chưa còn khóa: staff bấm Confirm tay
    let info;
    try {
        info = await payos.getPaymentInfo(creds, t.payos.orderCode);
        payosFailures.delete(t._id);
    } catch (err) {
        const f = payosFailures.get(t._id) || { n: 0, alerted: false };
        f.n += 1;
        payosFailures.set(t._id, f);
        log.warn('PAYOS', 'Hỏi trạng thái payOS lỗi (sẽ thử lại)', { ticket: t._id, lanLienTiep: f.n, loi: err.message });
        if (f.n >= PAYOS_FAIL_ALERT_AFTER && !f.alerted) {
            f.alerted = true;
            const ch = await client.channels.fetch(t._id).catch(() => null);
            await ch?.send?.({ content: `⚠️ Bot đang **không hỏi được trạng thái thanh toán payOS** (${f.n} lần liên tiếp). Bot vẫn tiếp tục thử lại, nhưng nếu khách đã chuyển khoản thì <@${C.CONFIRM_USER_ID}> kiểm tra rồi bấm **Confirm** để giao tay.` }).catch(() => null);
        }
        return;
    }
    const status = String(info?.status || '').toUpperCase();
    if (status === 'PENDING' || status === 'PROCESSING' || !status) return;
    payosFailures.delete(t._id);

    const channel = await client.channels.fetch(t._id).catch(() => null);
    if (!channel || !channel.send) return;   // kênh đã xóa: reconcileOnStartup xử lý

    const paid = Number(info.amountPaid ?? info.amount ?? 0);
    if (status === 'PAID' && paid >= Number(t.payos.amount)) {
        await db.updateTicket(t._id, { payos: { ...t.payos, state: 'paid', amountPaid: paid, paidAt: new Date().toISOString() }, paymentMethod: 'payOS (tự động xác nhận)' });
        log.info('PAYOS', 'Đã nhận đủ tiền, tự giao acc', { ticket: t._id, orderCode: t.payos.orderCode, amount: paid });
        await channel.send({ content: `💸 Bot đã nhận **${formatVND(paid)}** qua payOS. Đang tự động giao tài khoản cho <@${t.buyerId}>...` }).catch(() => null);
        await handleConfirm(autoConfirmInteraction(channel, t));
        return;
    }

    // Hết hạn / hủy / thiếu tiền: ngừng theo dõi, staff xử lý tay (nút Confirm vẫn dùng được)
    const state = status === 'PAID' ? 'underpaid' : status.toLowerCase();
    await db.updateTicket(t._id, { payos: { ...t.payos, state, amountPaid: paid } });
    const why = status === 'EXPIRED' ? 'Link thanh toán payOS **đã hết hạn**'
        : status === 'CANCELLED' ? 'Link thanh toán payOS **đã bị hủy**'
        : `payOS báo trạng thái **${status}** (đã nhận ${formatVND(paid)} / cần ${formatVND(t.payos.amount)})`;
    await channel.send({ content: `⚠️ ${why}. Nếu khách đã chuyển khoản, <@${C.CONFIRM_USER_ID}> kiểm tra rồi bấm **Confirm** để giao tay.` }).catch(() => null);
}

let payosRunning = false;
async function runPayosChecks() {
    if (payosRunning) return;   // lượt trước chưa xong thì bỏ qua, không chồng lượt
    payosRunning = true;
    try {
        for (const gid of guildIdsToSweep()) {
            await db.withGuild(gid, async () => {
                const tickets = (await db.listTickets()).filter(t => t.payos && t.payos.state === 'pending' && !t.confirmed);
                for (const t of tickets) {
                    await checkPayosTicket(t).catch(err => log.error('PAYOS', 'Lỗi kiểm tra ticket', { ticket: t._id, ...errInfo(err) }));
                }
            }).catch(err => console.error('[Lỗi quét payOS]:', gid, err.message));
        }
    } finally {
        payosRunning = false;
    }
}

// ==========================================
// NHẮC VOUCH (lưu trong DB, mỗi 60 giây quét 1 lần)
// ==========================================
// Quét nhắc vouch của TỪNG server (mỗi server có kho nhắc riêng)
async function runVouchReminders() {
    for (const gid of guildIdsToSweep()) {
        await db.withGuild(gid, () => runVouchRemindersForCurrentGuild()).catch(err => console.error('[Lỗi quét nhắc vouch]:', gid, err.message));
    }
}

// Tự đóng ticket: đã xác nhận đơn quá C.AUTO_CLOSE_MS mà không ai gõ .close
async function runAutoCloseTickets() {
    for (const gid of guildIdsToSweep()) {
        await db.withGuild(gid, () => runAutoCloseForCurrentGuild()).catch(err => console.error('[Lỗi quét tự đóng ticket]:', gid, err.message));
    }
}

async function runAutoCloseForCurrentGuild() {
    for (let n = 0; n < 50; n++) {
        const t = await db.claimDueAutoClose(Date.now());
        if (!t) return;
        try {
            const channel = await client.channels.fetch(t._id).catch(() => null);
            if (!channel) { await handleCancelTicket(t._id); continue; }
            // Chưa giao được thông tin acc cho khách (DM lỗi, còn chờ staff gửi lại): chưa đóng, hẹn lại để không mất đơn
            if (t.delivery === 'pending') {
                await db.updateTicket(t._id, { autoCloseAt: Date.now() + C.AUTO_CLOSE_MS });
                continue;
            }
            await channel.send({ content: '⏰ Đơn đã xác nhận được 1 giờ và chưa có ai đóng, ticket sẽ **tự đóng** ngay bây giờ. Cảm ơn bạn đã mua hàng!' }).catch(() => null);
            await closeTicketChannel(channel, null, C.CLOSE_DELAY_MS, '(tự động đóng sau 1 giờ kể từ khi xác nhận đơn)');
        } catch (err) {
            console.error('[Lỗi tự đóng ticket]:', t._id, err.message);
            await db.updateTicket(t._id, { autoCloseAt: Date.now() + 5 * 60_000 }).catch(() => null);
        }
    }
}

// Server cần quét: server chính + mọi server bot đang ở
function guildIdsToSweep() {
    return [...new Set([db.MAIN_GUILD_ID, ...(client.guilds?.cache ? client.guilds.cache.keys() : [])])];
}

async function runVouchRemindersForCurrentGuild() {
    const due = await db.getDueReminders(Date.now());
    for (const r of due) {
        try {
            if (!(await db.claimReminder(r._id, r.nextAt))) continue;   // instance khác đã lấy lịch này
            const template = `+1 legit <@${r.sellerId || process.env.OWNER_ID}> mfa`;
            const content = `👋 <@${r.buyerId}> bạn đừng quên vouch cho **${profile.brand()}** nhé!\n\n**Mẫu copy:**\n\`\`\`text\n${template}\n\`\`\``;
            // Nhắc ngay trong kênh ticket, không DM. Kênh đã xóa thì bỏ lịch nhắc.
            const ch = await client.channels.fetch(r._id).catch(() => null);
            if (!ch || !ch.send) { await db.deleteReminder(r._id); continue; }
            await ch.send({ content, allowedMentions: { users: [r.buyerId] } }).catch(() => null);
            const sent = (r.count || 0) + 1;
            if (sent >= C.VOUCH_REMINDER_DELAYS_MIN.length) {
                await db.deleteReminder(r._id);      // đã nhắc đủ số lần
            } else {
                await db.advanceReminder(r._id, sent, Date.now() + C.VOUCH_REMINDER_DELAYS_MIN[sent] * 60_000);
            }
        } catch (err) {
            console.error('[Lỗi Reminder Vouch]:', err.message);
        }
    }
}

// ==========================================
// DỌN DẸP KHI KHỞI ĐỘNG (bot tắt đột ngột có thể để lại tài khoản kẹt PROCESSING)
// ==========================================
async function reconcileOnStartup() {
    for (const gid of guildIdsToSweep()) {
        try {
            await db.withGuild(gid, async () => {
                for (const t of await db.listTickets()) {
                    if (!(await channelExists(t._id))) await handleCancelTicket(t._id);
                }
                for (const a of await db.findAccounts({ status: 'PROCESSING' })) {
                    const ticket = await db.getTicketByUsername(a._id);
                    if (!ticket) {
                        if (await db.releaseAccount(a._id)) await restoreAvailableCard(a, null);
                    }
                }
            });
        } catch (err) {
            console.error('[LỖI RECONCILE]:', gid, err);
        }
    }
}

// ==========================================
// INTERACTION: NÚT BUY (giữ chỗ nguyên tử để không bao giờ bán trùng)
// ==========================================
// Mỗi người chỉ xử lý 1 lượt BUY tại một thời điểm: bấm nhiều nút cùng lúc không vượt được giới hạn MAX_OPEN_TICKETS
const buyingNow = new Set();
async function handleBuy(interaction) {
    const lockKey = `${interaction.guildId}:${interaction.user.id}`;
    if (buyingNow.has(lockKey)) {
        return await interaction.reply({ content: '⏳ Bạn đang có một đơn đang được tạo, vui lòng đợi vài giây rồi thử lại!', flags: EPHEMERAL }).catch(() => null);
    }
    buyingNow.add(lockKey);
    try { return await handleBuyInner(interaction); } finally { buyingNow.delete(lockKey); }
}

async function handleBuyInner(interaction) {
    const username = interaction.customId.replace('buy_acc_', '').toLowerCase();
    const ownerId = process.env.OWNER_ID;

    const existing = await db.getAccount(username);
    if (!existing) {
        return await interaction.reply({
            content: '❌ Không tìm thấy thông tin tài khoản này trong hệ thống!',
            flags: EPHEMERAL
        });
    }
    if (existing.status === 'SOLD') {
        return await interaction.reply({ content: '❌ Tài khoản này đã được bán!', flags: EPHEMERAL });
    }
    if (existing.status === 'PROCESSING') {
        return await interaction.reply({
            content: '⏳ Tài khoản này hiện đang có người mở đơn giao dịch!',
            flags: EPHEMERAL
        });
    }

    await interaction.deferReply({ flags: EPHEMERAL });

    // Chống khóa kho: mỗi khách chỉ được mở tối đa N đơn chưa xác nhận cùng lúc (Staff/Owner không bị giới hạn)
    if (!checkStaffOrOwner(interaction.member)) {
        const maxOpen = parseInt(cfg('MAX_OPEN_TICKETS', interaction.guild), 10) || 2;
        if ((await db.countOpenTicketsByBuyer(interaction.user.id)) >= maxOpen) {
            return await interaction.editReply({
                content: `⚠️ Bạn đang có **${maxOpen} đơn chưa hoàn tất**. Vui lòng hoàn tất hoặc nhờ staff đóng bớt ticket cũ trước khi mua thêm!`
            });
        }
    }

    const cardChannelId = interaction.channelId || existing.cardChannelId;
    const cardMessageId = interaction.message?.id || existing.cardMessageId;

    // GIỮ CHỖ NGUYÊN TỬ: chỉ 1 người thắng, người bấm cùng lúc sẽ nhận null
    const account = await db.claimAccount(username, { cardChannelId, cardMessageId });
    if (!account) {
        return await interaction.editReply({
            content: '⏳ Tài khoản này vừa có người khác mở đơn hoặc đã được bán!'
        });
    }

    const guild = interaction.guild;
    const buyer = interaction.user;
    const sellerId = account.sellerId;
    let ticketChannel = null;
    let payosLink = null;   // link payOS đã tạo (để hủy nếu tạo ticket lỗi giữa chừng)

    try {
        const rw = [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.AttachFiles,
            PermissionFlagsBits.ReadMessageHistory
        ];
        const permissionOverwrites = [
            { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
            { id: buyer.id, type: OverwriteType.Member, allow: rw },
            {
                id: client.user.id,
                type: OverwriteType.Member,
                allow: [
                    PermissionFlagsBits.ViewChannel,
                    PermissionFlagsBits.SendMessages,
                    PermissionFlagsBits.EmbedLinks,
                    PermissionFlagsBits.AttachFiles,
                    PermissionFlagsBits.ReadMessageHistory,
                    PermissionFlagsBits.ManageChannels
                ]
            }
        ];
        // Ticket từ card (/stock acc, /dang_anh) là riêng tư: chỉ người mua, người bán và Owner (Staff / role Seller không được thêm).
        const ownerRoleId = cfg('OWNER_ROLE_ID', guild);
        if (isValidSnowflake(ownerRoleId)) permissionOverwrites.push({ id: ownerRoleId.trim(), type: OverwriteType.Role, allow: rw });
        // Bot Drew: role ping ticket được xem + nhắn
        const pingRoleId = profile.ticketPingRole(guild);
        if (pingRoleId && pingRoleId !== ownerRoleId?.trim()) permissionOverwrites.push({ id: pingRoleId, type: OverwriteType.Role, allow: rw });
        const alreadyAdded = new Set([buyer.id, client.user.id]);
        if (isValidSnowflake(sellerId)) {
            permissionOverwrites.push({ id: sellerId.trim(), type: OverwriteType.Member, allow: rw });
            alreadyAdded.add(sellerId.trim());
        }
        // Owner phụ (/owner add) và Owner gốc
        for (const id of [...getExtraOwners(guild), ownerId?.trim()]) {
            if (!isValidSnowflake(id) || alreadyAdded.has(id)) continue;
            permissionOverwrites.push({ id, type: OverwriteType.Member, allow: rw });
            alreadyAdded.add(id);
        }
        // CONFIRM_USER_ID là 1 Owner, được bấm Confirm nên phải thấy ticket (chỉ thêm khi họ ở trong server)
        const confirmId = C.CONFIRM_USER_ID;
        if (isValidSnowflake(confirmId) && !alreadyAdded.has(confirmId) && await guild.members.fetch(confirmId).catch(() => null)) {
            permissionOverwrites.push({ id: confirmId, type: OverwriteType.Member, allow: rw });
        }

        let parent = null;
        if (isValidSnowflake(cfg('TICKET_CATEGORY_ID', guild))) {
            const cat = guild.channels.cache.get(cfg('TICKET_CATEGORY_ID', guild));
            if (cat) parent = cat.id;
        }

        ticketChannel = await guild.channels.create({
            name: `ticket-${account.username.toLowerCase()}`,
            type: ChannelType.GuildText,
            parent,
            permissionOverwrites
        });

        const transferMemo = generateTransferMemo();
        const numericAmount = parseAmount(account.price);
        const displayPrice = numericAmount > 0 ? formatVND(numericAmount) : (account.price || 'Thoả thuận');

        await db.saveTicket(ticketChannel.id, {
            username: account.username,
            buyerId: buyer.id,
            sellerId: sellerId || ownerId,
            cardMessageId,
            cardChannelId,
            price: account.price,
            amount: numericAmount,
            transferMemo
        });

        // Card chuyển sang "Đang giao dịch" + đổi tên kênh ✅ -> ⌛
        const pendingRow = buildCardRow('pending', username, interaction.guildId);
        if (interaction.message) {
            await interaction.message.edit({ components: [pendingRow] }).catch(() =>
                setCardState(cardChannelId, cardMessageId, 'pending', username));
        } else {
            await setCardState(cardChannelId, cardMessageId, 'pending', username);
        }
        const cardChannel = interaction.channel || await client.channels.fetch(cardChannelId).catch(() => null);
        if (cardChannel?.name?.includes('✅')) renameInBackground(cardChannel, toPendingName(cardChannel.name));

        // Thông tin thanh toán
        let qrImageUrl = null;
        let qrInfoText = '';
        const isSellerOwner = isValidSnowflake(ownerId) && sellerId === ownerId;
        const targetSellerId = sellerId || ownerId;
        // Thứ tự ưu tiên: QR người bán -> QR ngân hàng của Owner (/set_qr) -> ảnh LINK_QR -> báo chưa cài
        let sellerQR = isValidSnowflake(targetSellerId) ? await db.getStaffQR(targetSellerId).catch(() => null) : null;
        let qrSource = 'nguoi_ban';
        if (!(sellerQR && sellerQR.bankName && sellerQR.accountNumber) && isValidSnowflake(ownerId) && ownerId.trim() !== targetSellerId) {
            const ownerQR = await db.getStaffQR(ownerId.trim()).catch(() => null);
            if (ownerQR && ownerQR.bankName && ownerQR.accountNumber) { sellerQR = ownerQR; qrSource = 'owner'; }
        }
        const hasBankQR = !!(sellerQR && sellerQR.bankName && sellerQR.accountNumber);
        const linkQr = (process.env.LINK_QR || '').trim();

        // payOS: seller có kênh riêng thì tạo link/QR, bot tự kiểm tra tiền và tự giao acc. Lỗi thì rơi về VietQR + Confirm tay.
        let payosQrBuf = null;
        let payosFailed = false;
        const payosCreds = await payosCredsFor(targetSellerId).catch(() => null);
        if (!payosCreds) {
            log.debug('PAYOS', 'Không dùng payOS cho đơn này', {
                nguoiBan: targetSellerId,
                lyDo: 'người bán chưa liên kết payOS (/payos set) và không phải Owner có PAYOS_* trong env'
            });
        }
        if (payosCreds && numericAmount > 0) {
            try {
                const expireMin = parseInt(process.env.PAYOS_EXPIRE_MIN, 10) || 30;
                const link = await payos.createPaymentLink(payosCreds, {
                    orderCode: payos.newOrderCode(), amount: numericAmount, description: transferMemo,
                    expiredAt: Math.floor(Date.now() / 1000) + expireMin * 60
                });
                payosQrBuf = await payos.qrToPng(link.qrCode);
                payosLink = link;
                log.info('PAYOS', 'Đã tạo link payOS cho đơn', { ticket: ticketChannel.id, orderCode: link.orderCode, soTien: numericAmount });
            } catch (err) {
                payosFailed = true;
                log.error('PAYOS', 'Tạo link payOS THẤT BẠI, dùng VietQR + Confirm tay', { nguoiBan: targetSellerId, loi: err.message });
            }
        }

        if (payosLink) {
            qrSource = 'payos';
            qrInfoText =
                `💰 **Số tiền:** \`${displayPrice}\`\n` +
                (payosLink.accountNumber ? `💳 **Số tài khoản:** \`${payosLink.accountNumber}\`\n` : '') +
                (payosLink.accountName ? `👤 **Chủ tài khoản:** \`${payosLink.accountName}\`\n` : '') +
                `\n*Hãy **quét mã QR bên dưới** (đã điền sẵn số tiền và nội dung, không sửa). Bot tự động xác nhận và giao tài khoản khi nhận đủ tiền.*`;
        } else if (hasBankQR) {
            qrImageUrl = buildVietQRUrl(sellerQR.bankName, sellerQR.accountNumber, numericAmount, transferMemo, sellerQR.bankType);
            qrInfoText =
                `🏦 **Ngân hàng:** \`${sellerQR.bankName}\`\n` +
                `💳 **Số tài khoản:** \`${sellerQR.accountNumber}\`\n` +
                `👤 **Chủ tài khoản:** \`${sellerQR.bankType || 'N/A'}\`\n` +
                `💰 **Số tiền:** \`${displayPrice}\`\n` +
                `📝 **Nội dung CK:** \`${transferMemo}\``;
        } else if (linkQr) {
            qrSource = 'LINK_QR';
            qrImageUrl = linkQr;
            qrInfoText =
                `💰 **Số tiền:** \`${displayPrice}\`\n` +
                `📝 **Nội dung CK:** \`${transferMemo}\`\n\n` +
                `*Mã QR thanh toán của Shop (nhớ ghi đúng nội dung chuyển khoản):*`;
        } else {
            qrSource = 'khong_co';
            qrInfoText =
                `💰 **Số tiền:** \`${displayPrice}\`\n` +
                `📝 **Nội dung CK:** \`${transferMemo}\`\n\n` +
                `⚠ Người bán (<@${sellerId || ownerId}>) chưa cài đặt mã QR ngân hàng bằng lệnh \`/set_qr\`! Vui lòng gửi STK trực tiếp tại đây.`;
        }
        log.info('QR', 'Chọn nguồn QR cho ticket', { nguon: qrSource, nguoiBan: targetSellerId, coAnh: !!qrImageUrl });
        // Lưu phương thức thanh toán để ghi vào bill
        const paymentMethod = qrSource === 'payos' ? 'payOS (chờ thanh toán)'
            : qrSource === 'LINK_QR' ? 'QR của shop (LINK_QR)'
            : qrSource === 'khong_co' ? 'Chuyển khoản thủ công (staff gửi STK)'
            : `VietQR · ${sellerQR.bankName}`;
        await db.updateTicket(ticketChannel.id, {
            paymentMethod,
            ...(payosLink ? { payos: { orderCode: payosLink.orderCode, paymentLinkId: payosLink.paymentLinkId || null, amount: numericAmount, sellerId: targetSellerId, state: 'pending', expiresAt: (payosLink.expiredAt || 0) * 1000 } } : {})
        }).catch(() => null);

        const embed = new EmbedBuilder()
            .setTitle(`🛒 ĐƠN MUA TÀI KHOẢN: ${account.username.toUpperCase()}`)
            .setColor('#00FFAA')
            .setDescription(
                `Xin chào <@${buyer.id}>! Bạn đang tạo đơn mua tài khoản **${account.username}**.\n\n` +
                `${qrInfoText}\n\n` +
                (payosLink
                    ? `*Thanh toán xong, bot sẽ **tự động giao tài khoản**, bạn không cần gửi bill.*\n`
                    : `*Vui lòng thanh toán đúng số tiền và nội dung chuyển khoản trên, sau đó gửi ảnh bill tại kênh này!*\n`) +
                `*Staff/Owner gõ \`.close\` để đóng ticket.*`
            )
            .setFooter({ text: `${profile.current().name} • Vui lòng chờ người bán xác nhận` })
            .setTimestamp();

        const qrImg = payosLink
            ? { files: [new AttachmentBuilder(payosQrBuf, { name: 'qr.png' })], imageUrl: 'attachment://qr.png' }
            : await prepareQrImage(qrImageUrl, { ticket: ticketChannel.id });
        if (qrImg.imageUrl) embed.setImage(qrImg.imageUrl);

        // Ticket chỉ đóng khi Staff/Owner gõ .close (không còn nút Close, khách không tự đóng được)
        const ticketRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`ticket_confirm_${account.username.toLowerCase()}`)
                .setLabel('Confirm').setEmoji('✅').setStyle(ButtonStyle.Success)
        );

        const ticketMsg = {
            content: `👋 <@${buyer.id}> đã tạo đơn mua tài khoản từ <@${sellerId || ownerId}>!` + (pingRoleId ? ` <@&${pingRoleId}>` : ''),
            embeds: [embed],
            allowedMentions: { parse: ['users'], roles: pingRoleId ? [pingRoleId] : [] },
            components: [ticketRow]
        };
        try {
            await ticketChannel.send({ ...ticketMsg, files: qrImg.files });
        } catch (sendErr) {
            // Gửi kèm file lỗi (vd thiếu quyền đính kèm): gửi lại bằng link ảnh trực tiếp để khách vẫn thấy QR
            log.warn('QR', 'Gửi ticket kèm ảnh QR lỗi, thử lại bằng link', { loi: sendErr.message, ticket: ticketChannel.id });
            if (qrImg.files.length && qrImageUrl) { try { embed.setImage(new URL(qrImageUrl).href); } catch (e) { embed.setImage(null); } }
            await ticketChannel.send(ticketMsg);
        }

        if (payosFailed) {
            await ticketChannel.send({ content: `⚠️ Không tạo được mã thanh toán tự động, đơn này sẽ **xác nhận thủ công** (<@${C.CONFIRM_USER_ID}> bấm Confirm sau khi nhận tiền).` }).catch(() => null);
        }
        await interaction.editReply({ content: `✅ Đã tạo kênh ticket cho bạn: <#${ticketChannel.id}>` });
    } catch (err) {
        if (payosLink) {
            const c = await payosCredsFor(sellerId || ownerId).catch(() => null);
            if (c) payos.cancelPaymentLink(c, payosLink.orderCode).catch(() => null);
        }
        // Có lỗi sau khi giữ chỗ: trả tài khoản về trạng thái bán và dọn kênh dở dang
        console.error('[LỖI TẠO ĐƠN]:', err);
        if (ticketChannel) {
            await db.deleteTicket(ticketChannel.id).catch(() => null);
            await ticketChannel.delete().catch(() => null);
        }
        if (await db.releaseAccount(username).catch(() => false)) {
            await restoreAvailableCard(account, { cardChannelId, cardMessageId, username: account.username });
        }
        await interaction.editReply({ content: `❌ Không thể tạo đơn: ${err.message}` }).catch(() => null);
    }
}

// ==========================================
// HOÀN TẤT ĐƠN (chạy lại nhiều lần vẫn an toàn: không đánh dấu bán / cộng doanh thu trùng)
// ==========================================
async function settleTicket(ticket) {
    const username = String(ticket.username).toLowerCase();
    const buyerId = ticket.buyerId;

    const soldAccount = await db.markAccountSold(username, { soldTo: buyerId });
    const account = soldAccount || await db.getAccount(username);

    const finalAmount = ticket.amount || parseAmount(account?.price) || 0;
    let revenue = 'zero';
    let milestone = [];
    if (buyerId && finalAmount > 0) {
        if (await db.markTicketRevenue(ticket._id)) {
            try {
                const updated = await db.recordCustomerPurchase(buyerId, finalAmount, 1);
                log.info('DONE', 'Ghi doanh thu từ Confirm', { buyerId, amount: finalAmount, tong: updated?.totalSpent, ticket: ticket._id });
                // Cấp role theo mốc chi tiêu. Lỗi ở bước này không được làm hỏng việc giao hàng.
                milestone = milestones.summaryLines(
                    await milestones.applyMilestones(client, buyerId, updated?.totalSpent || finalAmount, { reason: 'Confirm đơn' }).catch(err => {
                        log.error('MOC', 'Lỗi khi cấp role mốc sau Confirm', { buyerId, ...errInfo(err) });
                        return [];
                    }), formatVND);
            } catch (err) {
                await db.updateTicket(ticket._id, { revenueRecorded: false }).catch(() => null);   // cho phép thử lại
                throw err;
            }
            refreshLeaderboardMessage(client).catch(() => null);
            revenue = 'recorded';
        } else {
            revenue = 'already';
        }
    }
    return { account, revenue, milestone };
}

const buildResendRow = (username) => new ActionRowBuilder().addComponents(
    new ButtonBuilder()
        .setCustomId(`ticket_resend_${username}`)
        .setLabel('Gửi lại thông tin').setEmoji('📩').setStyle(ButtonStyle.Primary)
);

const billEmoji = (name, def) => fromEnvTrim(`BILL_EMOJI_${name}`) || def;
function fromEnvTrim(name) { const v = process.env[name]; return v && v.trim() ? v.trim() : ''; }

// ==========================================
// INTERACTION: NÚT CONFIRM (chỉ chạy được đúng 1 lần cho mỗi đơn)
// ==========================================
async function handleConfirm(interaction) {
    const ticket = await db.getTicket(interaction.channelId);
    if (!ticket) {
        return await interaction.reply({
            content: '❌ Không tìm thấy dữ liệu của đơn này (ticket đã bị xóa khỏi hệ thống). Hãy ghi doanh thu bằng `/done` và dùng `sold` thủ công.',
            flags: EPHEMERAL
        });
    }

    // Chỉ đúng 1 người (CONFIRM_USER_ID) được xác nhận đơn bằng tay. Bot tự xác nhận khi payOS đã nhận đủ tiền (autoConfirm).
    if (!interaction.autoConfirm && String(interaction.user?.id) !== C.CONFIRM_USER_ID) {
        return await interaction.reply({
            content: `❌ **Từ chối:** Chỉ <@${C.CONFIRM_USER_ID}> mới có quyền xác nhận đơn!`,
            flags: EPHEMERAL
        });
    }

    await interaction.deferReply();

    // Khóa nguyên tử: bấm lần 2 (hoặc 2 người bấm cùng lúc) sẽ không làm gì cả.
    // Khóa xong ticket ở trạng thái delivery='pending' nên nếu có lỗi giữa chừng vẫn gửi lại / khôi phục được.
    const locked = await db.lockTicketConfirm(interaction.channelId, interaction.user.id, C.AUTO_CLOSE_MS);
    if (!locked) {
        return await interaction.editReply({ content: '⚠️ Đơn này đã được xác nhận trước đó, không thể xác nhận lại.' });
    }

    const username = String(ticket.username).toLowerCase();
    const buyerId = ticket.buyerId;
    const ownerId = process.env.OWNER_ID;

    // Giao thông tin đăng nhập. delivery: 'dm' | 'pending' (DM thất bại, còn lưu) | 'manual' (kho không có thông tin)
    let account = null;
    let revenue = 'zero';
    let milestone = [];
    let delivery = 'pending';
    let problem = null;   // { stage, err } nếu giao acc gặp trục trặc
    try {
        ({ account, revenue, milestone } = await settleTicket(locked));
        if (buyerId) {
            // Tặng role (đã có thì thôi) + thả emoji tin legit; lỗi ở đây không làm hỏng đơn
            const rewards = await rewardAfterDone({ client, guild: interaction.guild, userId: buyerId, reason: 'Confirm đơn' }).catch(() => null);
            milestone = [...milestone, ...rewardLines(rewards)];
        }

        const buyerUser = buyerId ? await client.users.fetch(buyerId).catch(() => null) : null;
        let creds = null;
        let credsError = null;
        try {
            creds = await db.getAccountCredentials(username);
        } catch (err) {
            credsError = err;
            console.error('[LỖI GIẢI MÃ THÔNG TIN TÀI KHOẢN]:', err.message);
        }
        delivery = 'manual';
        if (credsError) {
            delivery = 'pending';
            problem = { stage: 'Không giải mã được thông tin đăng nhập trong kho (kiểm tra DATA_ENCRYPTION_KEY / dữ liệu acc)', err: credsError };
        } else if (creds) {
            const out = {};
            if (!buyerUser) {
                delivery = 'pending';
                problem = { stage: 'Không tìm thấy buyer trên Discord nên không gửi được DM' };
            } else if (await sendCredentialsDM(buyerUser, account, creds, interaction.guild, out, ticket)) {
                delivery = 'dm';
            } else {
                delivery = 'pending';
                problem = { stage: 'Gửi DM thông tin tài khoản cho buyer thất bại', err: out.error };
            }
        }
        if (delivery === 'dm') {
            // giao xong là xóa khỏi kho; xóa lỗi thì vẫn là đã giao, chỉ báo để xử lý tay
            await db.wipeCredentials(username).catch(err => reportDeliveryProblem({
                client, guild: interaction.guild, channel: interaction.channel, ticket, stage: 'Đã gửi DM nhưng KHÔNG xóa được thông tin đăng nhập khỏi kho', err,
                next: 'Xóa thủ công thông tin đăng nhập của acc này trong kho.', quiet: true
            }));
        }
        await db.updateTicket(interaction.channelId, { delivery });
    } catch (err) {
        console.error('[LỖI HOÀN TẤT ĐƠN]:', err);
        await reportDeliveryProblem({
            client, guild: interaction.guild, channel: interaction.channel, ticket, stage: 'Hoàn tất đơn sau Confirm bị lỗi (đơn đã khóa)', err,
            next: 'Staff bấm **Gửi lại thông tin** (hoặc gõ `.resend`) để bot làm tiếp.', quiet: true
        });
        await interaction.channel.send({
            content: '⚠️ Đơn đã được khóa nhưng gặp lỗi khi hoàn tất. Staff bấm **Gửi lại thông tin** (hoặc gõ `.resend`) để bot làm tiếp phần còn lại.',
            components: [buildResendRow(username)]
        }).catch(() => null);
        return await interaction.editReply({ content: `❌ Gặp lỗi khi hoàn tất đơn: ${err.message}. Hãy bấm **Gửi lại thông tin** để thử lại.` }).catch(() => null);
    }

    const deliveryText = {
        dm: `Thông tin tài khoản đã được gửi trực tiếp qua tin nhắn riêng (DM) của <@${buyerId}> để bảo mật tuyệt đối!\n\n*Vui lòng kiểm tra hộp thư tin nhắn riêng (DMs) của bạn.*`,
        pending: (problem && !isDmClosed(problem.err))
            ? `⚠️ Bot **chưa gửi được** thông tin tài khoản cho <@${buyerId}>: ${problem.stage}.\n\nOwner và người bán đã được báo. Staff bấm **Gửi lại thông tin** để thử lại.`
            : `⚠️ Bot **chưa gửi được** thông tin tài khoản vì <@${buyerId}> đang tắt tin nhắn riêng (DM) từ thành viên máy chủ.\n\nHãy bật lại DM, sau đó staff bấm **Gửi lại thông tin**.`,
        manual: `Tài khoản này chưa có thông tin đăng nhập trong kho của bot, staff sẽ bàn giao trực tiếp cho <@${buyerId}>.`
    }[delivery];

    await interaction.channel.send({
        content: buyerId ? `🎉 Chúc mừng <@${buyerId}> đã hoàn tất giao dịch!` : '🎉 Giao dịch hoàn tất!',
        embeds: [
            new EmbedBuilder()
                .setTitle('✅ GIAO DỊCH THÀNH CÔNG')
                .setColor(delivery === 'dm' ? '#00FF00' : '#FFAA00')
                .setDescription(deliveryText + (milestone.length ? `\n\n${milestone.join('\n')}` : '') + '\n\n*Staff/Owner gõ `.close` để đóng ticket sau khi xong việc. Nếu không ai đóng, ticket tự đóng sau 1 giờ kể từ khi xác nhận đơn.*')
        ],
        components: delivery === 'pending' ? [buildResendRow(username)] : []
    });
    // Báo Owner + người bán (và gọi staff trong ticket nếu lỗi không phải do buyer tắt DM)
    if (problem) {
        await reportDeliveryProblem({
            client, guild: interaction.guild, channel: interaction.channel, ticket, ...problem,
            next: 'Sau khi xử lý, staff bấm **Gửi lại thông tin** (hoặc gõ `.resend`) trong ticket.', quiet: isDmClosed(problem.err)
        });
    }

    // Cập nhật card thành SOLD + đổi tên ❌ + chuyển danh mục Sold
    const cardChannelId = ticket.cardChannelId || account?.cardChannelId;
    const cardMessageId = ticket.cardMessageId || account?.cardMessageId;
    if (cardChannelId) {
        try {
            const cardChannel = await setCardState(cardChannelId, cardMessageId, 'sold', username);
            if (cardChannel) {
                // Chuyển danh mục TRƯỚC, đổi tên SAU: đổi tên bị Discord giới hạn 2 lần / 10 phút và dùng chung hàng đợi
                // PATCH kênh, nếu đổi tên trước thì lệnh chuyển danh mục có thể bị kẹt phía sau.
                const soldCatId = await getSoldCategoryId(cardChannel.guild);
                const moved = await moveToSoldCategory(cardChannel, soldCatId, cardChannel.guild || interaction.guild);
                if (!moved.ok) {
                    log.error('SOLD', 'Confirm: chuyển kênh sang danh mục Sold THẤT BẠI', { channelId: cardChannel.id, kenh: cardChannel.name, danhmuc: soldCatId || '(chưa đặt)', ...(moved.err ? errInfo(moved.err) : {}), vande: moved.problem, goiy: hint(moved.err) });
                    const warn = await cardChannel.send({ content: `⚠️ Đã bán nhưng **chưa chuyển được kênh sang danh mục Sold**:\n• ${moved.problem}` }).catch(() => null);
                    if (warn) setTimeout(() => warn.delete().catch(() => null), 60_000);
                }
                if (/[✅⌛]/u.test(cardChannel.name || '')) renameInBackground(cardChannel, toSoldName(cardChannel.name));

                const soldEmbed = new EmbedBuilder()
                    .setAuthor({
                        name: interaction.guild.name,
                        iconURL: interaction.guild.iconURL({ dynamic: true }) || undefined
                    })
                    .setDescription(soldEmbedDescription(cardChannel.guild))
                    .setColor('#2b2d31');
                await cardChannel.send({ embeds: [soldEmbed] }).catch(() => null);
            }
        } catch (err) {
            console.error('Lỗi khi cập nhật nút SOLD trên card:', err);
            await reportDeliveryProblem({ client, guild: interaction.guild, channel: interaction.channel, ticket, stage: 'Không cập nhật được card SOLD / chuyển kênh sang danh mục Sold', err, quiet: true });
        }
    }

    // Gửi bill vào kênh BILL_ID (acc đăng bằng /dang_anh - Liên Quân: không gửi bill)
    const billId = cfg('BILL_ID', interaction.guild) || process.env.BILL_ID;   // chưa đặt thì dùng kênh bill mặc định (DEFAULT_CHANNELS)
    if (account?.game !== 'lienquan' && billId && isValidSnowflake(billId.trim())) {
        try {
            const billChannel = await client.channels.fetch(billId.trim()).catch(() => null);
            if (billChannel) {
                const buyerMention = buyerId ? `<@${buyerId}>` : 'Người mua';
                const buyerUser = buyerId ? await client.users.fetch(buyerId).catch(() => null) : null;
                const buyerTag = buyerUser?.username ? `@${buyerUser.username}` : '*(không lấy được username)*';
                const sellerId = ticket.sellerId || account?.sellerId || ownerId;
                const sellerUser = sellerId ? await client.users.fetch(sellerId).catch(() => null) : null;
                const targetUsername = account?.username || ticket.username || username;
                const targetPrice = account?.price || ticket.price || 'N/A';
                const billText = `(${buyerMention}) Đã Mua tài khoản ( ${targetUsername} ) với giá ( ${targetPrice} )`;

                let billAttachment = null;
                let billImageName = null;
                if (account) {
                    const billCard = await renderAccountCard({ ...account, username: account.username || targetUsername, price: account.price || targetPrice });
                    if (billCard) {
                        billImageName = `bill_${billCard.name}`;
                        billAttachment = new AttachmentBuilder(billCard.buffer, { name: billImageName });
                    }
                }

                const unix = Math.floor(Date.now() / 1000);
                const billEmbed = new EmbedBuilder()
                    .setColor('#2b2d31')
                    .setDescription(`## ${billEmoji('SET', '🧾')} BILL ĐƠN HÀNG ${billEmoji('SET', '🧾')}`)
                    .addFields(
                        { name: '👤 Buyer', value: `${buyerMention}\n${buyerTag}`, inline: true },
                        { name: '🧑‍💼 Seller', value: sellerId ? `<@${sellerId}>\n${sellerUser?.username ? `@${sellerUser.username}` : ''}`.trim() : 'N/A', inline: true },
                        { name: '💰 Đơn giá', value: `\`${targetPrice}\``, inline: true },
                        { name: '🎮 Tài khoản stock', value: `\`${targetUsername}\``, inline: true },
                        { name: '🏅 Rank', value: String(account?.rank || 'NON').slice(0, 1000), inline: true },
                        { name: '🧣 Capes', value: String(account?.capes || '').trim().slice(0, 1000) || '*(không có)*', inline: true },
                        { name: '💳 Phương thức', value: ticket.paymentMethod || '*(không rõ)*', inline: true },
                        { name: '📍 Kênh', value: `Ticket: <#${interaction.channelId}>${(ticket.cardChannelId || account?.cardChannelId) ? `\nCard: <#${ticket.cardChannelId || account?.cardChannelId}>` : ''}`, inline: true },
                        { name: '🕒 Thời gian', value: `<t:${unix}:F> (<t:${unix}:R>)` }
                    )
                    .setTimestamp();
                if (billAttachment) billEmbed.setImage(`attachment://${billImageName}`);
                await billChannel.send({ content: billText, embeds: [billEmbed], ...(billAttachment ? { files: [billAttachment] } : {}) });
            } else {
                await reportDeliveryProblem({ client, guild: interaction.guild, channel: interaction.channel, ticket, stage: `Không tìm thấy kênh bill (${billId.trim()}), bill chưa được gửi`, next: 'Kiểm tra BILL_ID / `/config` và quyền xem kênh của bot.', quiet: true });
            }
        } catch (billErr) {
            console.error('Lỗi khi gửi card bill vào kênh BILL_ID:', billErr);
            await reportDeliveryProblem({ client, guild: interaction.guild, channel: interaction.channel, ticket, stage: 'Không gửi được bill vào kênh bill', err: billErr, quiet: true });
        }
    }

    const doneText = {
        dm: '✅ Đơn hàng đã được xác nhận thành công! Thông tin tài khoản đã gửi qua DMs.',
        pending: '✅ Đã xác nhận đơn, nhưng **chưa gửi được DM** cho khách. Bấm **Gửi lại thông tin** khi khách đã bật DM.',
        manual: '✅ Đã xác nhận đơn. Kho chưa có thông tin đăng nhập của tài khoản này, hãy bàn giao thủ công cho khách.'
    }[delivery];
    await interaction.editReply({
        content: doneText + (revenue === 'zero'
            ? '\n⚠️ Giá đơn không hợp lệ nên **chưa ghi doanh thu**. Hãy ghi bằng `/done` ở một kênh khác.'
            : '')
    });

    // Nhắc vouch (lưu DB, tối đa 3 lần)
    if (buyerId) {
        await db.scheduleVouchReminder({
            channelId: interaction.channelId,
            buyerId,
            sellerId: ticket.sellerId || account?.sellerId || ownerId,
            username
        }, C.VOUCH_REMINDER_DELAYS_MIN[0] * 60_000).catch(err => console.error('[Lỗi lưu nhắc vouch]:', err.message));
    }
}

// ==========================================
// GỬI LẠI THÔNG TIN (nút "Gửi lại thông tin" hoặc lệnh .resend)
// ==========================================
const RESEND_TEXT = {
    dm_failed: '❌ Vẫn chưa gửi được DM cho khách. Hãy nhờ khách bật tin nhắn riêng rồi thử lại.',
    no_creds: '⚠️ Kho không còn thông tin đăng nhập của tài khoản này. Hãy bàn giao thủ công cho khách.',
    decrypt_error: '❌ Không giải mã được thông tin đăng nhập trong kho (đã báo Owner). Kiểm tra DATA_ENCRYPTION_KEY rồi thử lại, hoặc bàn giao thủ công.',
    ok: '✅ Đã gửi lại thông tin cho khách qua DM.'
};

// Trả về 'ok' | 'dm_failed' | 'no_creds' | 'decrypt_error'. Làm nốt các bước dở dang (đánh dấu SOLD, ghi doanh thu) trước khi gửi.
async function resendCredentials({ channel, guild, ticket }) {
    const username = ticket.usernameLower || String(ticket.username || '').toLowerCase();
    await settleTicket(ticket).catch(err => console.error('[LỖI HOÀN TẤT KHI GỬI LẠI]:', err.message));

    const [account, buyerUser] = await Promise.all([
        db.getAccount(username),
        client.users.fetch(ticket.buyerId).catch(() => null)
    ]);
    let creds = null;
    try { creds = await db.getAccountCredentials(username); } catch (err) {
        console.error('[LỖI GIẢI MÃ]:', err.message);
        await reportDeliveryProblem({ client, guild, channel, ticket, stage: 'Gửi lại: không giải mã được thông tin đăng nhập trong kho', err, quiet: true });
        return 'decrypt_error';
    }

    if (!creds) {
        await db.updateTicket(channel.id, { delivery: 'manual' });
        return 'no_creds';
    }
    const dmOut = {};
    if (!(await sendCredentialsDM(buyerUser, account, creds, guild, dmOut, ticket))) {
        if (!isDmClosed(dmOut.error)) {
            await reportDeliveryProblem({ client, guild, channel, ticket, stage: buyerUser ? 'Gửi lại: gửi DM cho buyer thất bại' : 'Gửi lại: không tìm thấy buyer trên Discord', err: dmOut.error, quiet: true });
        }
        return 'dm_failed';
    }

    await db.wipeCredentials(username).catch(err => reportDeliveryProblem({ client, guild, channel, ticket, stage: 'Đã gửi DM nhưng KHÔNG xóa được thông tin đăng nhập khỏi kho', err, next: 'Xóa thủ công thông tin đăng nhập của acc này trong kho.', quiet: true }));
    await db.updateTicket(channel.id, { delivery: 'dm' });
    return 'ok';
}

async function handleResend(interaction) {
    const ticket = await db.getTicket(interaction.channelId);
    const isSeller = ticket && interaction.user.id === ticket.sellerId;
    if (!checkStaffOrOwner(interaction.member) && !isSeller) {
        return await interaction.reply({ content: '❌ Bạn không có quyền thực hiện thao tác này!', flags: EPHEMERAL });
    }
    if (!ticket || !ticket.confirmed || ticket.delivery !== 'pending') {
        return await interaction.reply({ content: 'ℹ️ Không còn thông tin nào cần gửi lại cho đơn này.', flags: EPHEMERAL });
    }

    await interaction.deferReply({ flags: EPHEMERAL });
    let result;
    try {
        result = await resendCredentials({ channel: interaction.channel, guild: interaction.guild, ticket });
    } catch (err) {
        await reportDeliveryProblem({ client, guild: interaction.guild, channel: interaction.channel, ticket, stage: 'Gửi lại thông tin bị lỗi', err, quiet: true });
        return await interaction.editReply({ content: `❌ Lỗi khi gửi lại: ${err.message}. Đã báo Owner.` }).catch(() => null);
    }
    if (result !== 'ok') return await interaction.editReply({ content: RESEND_TEXT[result] });

    await interaction.message?.edit({ components: [] }).catch(() => null);
    await interaction.channel.send({ content: `✅ Đã gửi thông tin tài khoản cho <@${ticket.buyerId}> qua DM.` }).catch(() => null);
    await interaction.editReply({ content: RESEND_TEXT.ok });
}

async function handleResendCommand(message) {
    const ticket = await db.getTicket(message.channel.id);
    if (!ticket) return;
    const isSeller = message.author.id === ticket.sellerId;
    if (!checkStaffOrOwner(message.member) && !isSeller) {
        return await message.reply({ content: '❌ Bạn không có quyền thực hiện thao tác này!' }).catch(() => null);
    }
    if (!ticket.confirmed || ticket.delivery !== 'pending') {
        return await message.reply({ content: 'ℹ️ Không còn thông tin nào cần gửi lại cho đơn này.' }).catch(() => null);
    }
    let result;
    try {
        result = await resendCredentials({ channel: message.channel, guild: message.guild, ticket });
    } catch (err) {
        await reportDeliveryProblem({ client, guild: message.guild, channel: message.channel, ticket, stage: 'Gửi lại thông tin bị lỗi', err, quiet: true });
        return await message.reply({ content: `❌ Lỗi khi gửi lại: ${err.message}. Đã báo Owner.` }).catch(() => null);
    }
    if (result === 'ok') {
        await message.channel.send({ content: `✅ Đã gửi thông tin tài khoản cho <@${ticket.buyerId}> qua DM.` }).catch(() => null);
    } else {
        await message.reply({ content: RESEND_TEXT[result] }).catch(() => null);
    }
}

// ==========================================
// ĐÓNG TICKET: CHỈ Staff / Owner (gõ .close trong kênh ticket)
// ==========================================
async function checkCanClose({ channelId, userId, member }) {
    const ticket = await db.getTicket(channelId);
    if (!ticket) return { ok: false, msg: 'ℹ️ Kênh này không phải ticket đang mở.' };
    if (!checkStaffOrOwner(member)) {
        return { ok: false, msg: '❌ **Từ chối:** Chỉ Staff hoặc Owner mới được đóng ticket (gõ `.close`).' };
    }
    // Chưa giao được thông tin cho khách thì không cho đóng (tránh mất tài khoản đã bán). Owner được đóng cưỡng bức.
    if (ticket.confirmed && ticket.delivery === 'pending' && !isOwnerId(userId, member?.guild)) {
        return {
            ok: false,
            msg: '⚠️ Chưa gửi được thông tin tài khoản cho khách! Hãy bấm **Gửi lại thông tin** (hoặc gõ `.resend`) hoặc bàn giao thủ công trước khi đóng (Owner có thể đóng cưỡng bức).'
        };
    }
    return { ok: true };
}

// Kênh có chữ "ticket" trong tên (ticket mua acc, ticket tạo từ .panel...) đều đóng được bằng .close, kể cả không có trong DB
const isTicketNamed = (channel) => /ticket/i.test(channel?.name || '');

// Kênh hệ thống đã cấu hình (transcript, bill, kho, legit, hướng dẫn...) hoặc nằm trong danh mục kho / sold: KHÔNG bao giờ đóng bằng tên
function isProtectedChannel(guild, channel) {
    const keys = ['TRANSCRIPT_ID', 'BILL_ID', 'STOCK_ID', 'AUTOREACTER_VOUCH', 'KENH_VOUCH', 'KENH_YOUTUBE', 'KENH_2FA', 'KENH_LOCK'];
    const ids = new Set(keys.map(k => String(cfg(k, guild) || '').trim()).filter(Boolean));
    if (ids.has(channel.id) || (channel.parentId && ids.has(channel.parentId))) return true;
    const soldCat = String(cfg('SOLD_CATEGORY_ID', guild) || '').trim();
    if (soldCat && channel.parentId === soldCat) return true;
    return isLegitChannel(guild.id, channel.id);
}

async function handleCloseCommand(message) {
    const inDb = await db.getTicket(message.channel.id);
    if (!inDb) {
        if (!isTicketNamed(message.channel)) return;   // không phải ticket: bỏ qua, không làm phiền chat thường
        if (isProtectedChannel(message.guild, message.channel)) {
            if (checkStaffOrOwner(message.member)) await message.reply({ content: '🛡️ Đây là kênh hệ thống (transcript / bill / kho / legit...), bot **không đóng** bằng `.close`.' }).catch(() => null);
            return;
        }
        if (!checkStaffOrOwner(message.member)) {
            return await message.reply({ content: '❌ **Từ chối:** Chỉ Staff hoặc Owner mới được đóng ticket (gõ `.close`).' }).catch(() => null);
        }
        await message.channel.send({ content: '🔒 Kênh ticket này đã được đóng và sẽ xoá sau 5 giây...' }).catch(() => null);
        return await closeTicketChannel(message.channel, message.author);
    }
    const check = await checkCanClose({ channelId: message.channel.id, userId: message.author.id, member: message.member });
    if (!check.ok) return await message.reply({ content: check.msg }).catch(() => null);
    await message.channel.send({ content: '🔒 Kênh ticket này đã được đóng và sẽ xoá sau 5 giây...' }).catch(() => null);
    await closeTicketChannel(message.channel, message.author);
}

// Nút Close cũ (ticket tạo từ bản trước còn nút này): cùng quy tắc, chỉ Staff/Owner
async function handleClose(interaction) {
    const check = await checkCanClose({ channelId: interaction.channelId, userId: interaction.user.id, member: interaction.member });
    if (!check.ok) return await interaction.reply({ content: check.msg, flags: EPHEMERAL });
    await interaction.reply({ content: '🔒 Kênh ticket này đã được đóng và sẽ xoá sau 5 giây...' });
    await closeTicketChannel(interaction.channel, interaction.user);
}

// ==========================================
// INTERACTION CREATE
// ==========================================
// Lệnh slash chỉ dành cho Owner/Staff
const STAFF_RESTRICTED_COMMANDS = ['restock', 'leaderboard', 'skin', 'dang_anh', 'done', 'add_acc', 'sticky', 'taokenh', 'xoakenh', 'payos'];
// Lệnh chỉ Owner dùng được
const OWNER_ONLY_COMMANDS = ['staff', 'config', 'set_kenhsold', 'owner'];

async function handleInteraction(interaction) {
    return db.withGuild(interaction.guildId || interaction.guild?.id, () => handleInteractionInner(interaction));
}

async function featureOff(interaction) {
    const msg = { content: '❌ Tính năng này không có trong bot này.', ...(interaction.isButton?.() || interaction.isStringSelectMenu?.() ? { flags: EPHEMERAL } : {}) };
    if (interaction.deferred || interaction.replied) return interaction.followUp(msg).catch(() => null);
    return interaction.reply(msg).catch(() => null);
}

async function handleInteractionInner(interaction) {
    try {
        if (interaction.guildId && !profile.guildAllowed(interaction.guildId)) return;   // ALLOWED_GUILD_IDS: bỏ qua server lạ
        if (interaction.isChatInputCommand()) {
            if (!profile.commandEnabled(interaction.commandName)) return await featureOff(interaction);
            if (OWNER_ONLY_COMMANDS.includes(interaction.commandName) && !isOwnerId(interaction.user?.id, interaction.guild)) {
                return await interaction.reply({
                    content: '❌ **Từ chối:** Lệnh này chỉ dành riêng cho Owner!',
                    allowedMentions: { parse: [] }
                });
            }
            if (STAFF_RESTRICTED_COMMANDS.includes(interaction.commandName) && !checkStaffOrOwner(interaction.member)) {
                return await interaction.reply({
                    content: '❌ **Từ chối:** Bạn không có quyền sử dụng lệnh này! (Yêu cầu vai trò Staff hoặc Owner)',
                    allowedMentions: { parse: [] }
                });
            }
            const command = client.commands.get(interaction.commandName);
            if (!command) return;
            await command.execute(interaction);
            return;
        }

        if (interaction.isModalSubmit()) {
            if (String(interaction.customId).startsWith(payosCommand.MODAL_PREFIX)) {
                if (!profile.has('autobuy')) return await featureOff(interaction);
                return await payosCommand.handleModal(interaction);
            }
            if (interaction.customId === 'modal_add_acc') {
                if (!profile.has('autobuy')) return await featureOff(interaction);
                if (!checkStaffOrOwner(interaction.member)) {
                    return await interaction.reply({ content: '❌ Bạn không có quyền thêm tài khoản!', allowedMentions: { parse: [] } });
                }

                const parsed = parseAccountForm(interaction.fields.getTextInputValue('account_data'));
                if (!parsed) {
                    return await interaction.reply({
                        content: '❌ **Lỗi:** Không tìm thấy dòng `Username: <tên>` trong nội dung dán vào!',
                        allowedMentions: { parse: [] }
                    });
                }

                // Acc đang bán đã có người bán (chọn ở /stock acc hoặc người /dang_anh) thì giữ nguyên, người nạp thông tin không thay thế
                const current = await db.getAccount(parsed.username);
                const keptSellerId = current && current.status !== 'SOLD' ? current.sellerId : null;

                // Kiểm tra PROCESSING nằm ngay trong câu lệnh ghi (nguyên tử), không có khoảng hở để bán trùng
                const saved = await db.upsertAccount({
                    username: parsed.username,
                    capes: parsed.capes,
                    sellerId: keptSellerId || interaction.user.id,
                    status: 'AVAILABLE'
                }, parsed.credentials);
                if (!saved) {
                    return await interaction.reply({
                        content: '⏳ Tài khoản này đang có đơn giao dịch, không thể nạp lại thông tin lúc này!',
                        allowedMentions: { parse: [] }
                    });
                }

                await interaction.reply({
                    content: `✅ **Đã thêm tài khoản vào kho thành công!**\n` +
                             `👤 **Username:** \`${parsed.username}\`\n` +
                             `🧑‍💼 **Người bán:** <@${keptSellerId || interaction.user.id}>\n` +
                             `✨ **Capes:** ${parsed.capes || '(Không có)'}\n` +
                             `📧 **Primary Email:** \`${maskEmail(parsed.credentials.primaryEmail)}\`\n` +
                             (parsed.hasCredentials
                                 ? `🔐 **Thông tin đăng nhập:** đã mã hóa và lưu an toàn\n`
                                 : `⚠️ **Không đọc được thông tin đăng nhập nào** (Password, Email, Secret Key...). Bot sẽ không tự DM được khi bán!\n`) +
                             `🔒 **Trạng thái:** Sẵn sàng bán\n` +
                             `*Bây giờ bạn có thể dùng lệnh \`/stock acc username:${parsed.username} price:<giá>\` để đăng card bán!*`,
                    allowedMentions: { parse: [] }
                });
                return;
            }
        }

        if (interaction.isStringSelectMenu?.() && isCategoryPicker(interaction.customId)) {
            if (!profile.has('sold')) return await featureOff(interaction);
            return await handleCategoryPick(interaction);
        }

        if (interaction.isButton()) {
            const customId = interaction.customId;

            if (customId === 'btn_refresh_leaderboard') {
                if (!profile.has('bxh')) return await featureOff(interaction);
                await interaction.update(await buildLeaderboardPayload(interaction.guild));
                return;
            }

            if (customId === 'btn_copy_template_vouch') {
                const mentionId = process.env.VOUCH_MENTION_ID || process.env.OWNER_ID || '';
                const mention = /^\d{17,20}$/.test(String(mentionId).trim()) ? `<@${String(mentionId).trim()}>` : '@người_bán';
                return await interaction.reply({
                    content: `\`\`\`text\n+1 legit ${mention}  mfa\n\`\`\``,
                    flags: EPHEMERAL
                });
            }

            if (customId === 'guide_how_to_buy') {
                if (!profile.has('autobuy')) return await featureOff(interaction);
                const guideEmbed = new EmbedBuilder()
                    .setColor('#00FFAA')
                    .setDescription(
                        `# Cách mua tài khoản tại ${profile.brand()}  ✅\n` +
                        `> Nếu bạn thấy tài khoản ưng ý hãy bấm **BUY** 🛒\n` +
                        `> Bot sẽ tự động tạo ticket giao dịch riêng cho bạn và Seller\n` +
                        `> Sau đó tiến hành chuyển khoản theo mã QR và nội dung chỉ định\n` +
                        `> Khi thanh toán hoàn tất, bot sẽ gửi thông tin tài khoản qua tin nhắn riêng (DM)\n` +
                        `> ⚠️ **Lưu ý:** Hãy bật tính năng "Cho phép tin nhắn trực tiếp từ thành viên máy chủ"!`
                    );
                return await interaction.reply({ embeds: [guideEmbed], flags: EPHEMERAL });
            }

            if (!profile.has('autobuy') && (isPanelButton(customId) || /^(buy_acc_|ticket_(confirm|resend|close)_)/.test(customId))) return await featureOff(interaction);
            if (isPanelButton(customId)) return await handlePanelButton(interaction, client);
            if (customId.startsWith('buy_acc_')) return await handleBuy(interaction);
            if (customId.startsWith(`${qrRequests.PREFIX}_`)) return await handleQrRequestButton(interaction);
            if (customId.startsWith('ticket_confirm_')) return await handleConfirm(interaction);
            if (customId.startsWith('ticket_resend_')) return await handleResend(interaction);
            if (customId.startsWith('ticket_close_')) return await handleClose(interaction);
        }
    } catch (error) {
        if (error.code === 10062 || error.code === 40060) return;
        console.error('[LỖI INTERACTION]:', error);
        // Luôn báo lại cho người dùng thay vì để họ thấy "ứng dụng không phản hồi"
        try {
            const msg = { content: '❌ Đã xảy ra lỗi khi xử lý thao tác này. Vui lòng thử lại hoặc báo staff.', ...(interaction.isButton?.() || interaction.isStringSelectMenu?.() ? { flags: EPHEMERAL } : {}) };
            if (interaction.deferred || interaction.replied) await interaction.followUp(msg);
            else await interaction.reply(msg);
        } catch { /* không phản hồi được thì thôi */ }
    }
}

// ==========================================
// MESSAGE CREATE
// ==========================================
const stickyState = new Map();

// Chống spam kênh legit: 1 người chỉ được đếm 1 lần / LEGIT_COOLDOWN_SEC giây
const legitCooldown = new Map();
function onLegitCooldown(userId, guildId = '') {
    const waitMs = C.LEGIT_COOLDOWN_SEC * 1000;
    if (!waitMs) return false;
    const k = `${guildId}:${userId}`;   // tính riêng từng server: khách vouch ở server này không bị chặn ở server kia
    const last = legitCooldown.get(k) || 0;
    if (Date.now() - last < waitMs) return true;
    legitCooldown.set(k, Date.now());
    if (legitCooldown.size > 5000) {
        for (const [id, t] of legitCooldown) if (Date.now() - t > waitMs) legitCooldown.delete(id);
    }
    return false;
}

// Chống spam lệnh .bxh: 1 người / 1 server / BXH_COOLDOWN_SEC giây (mặc định 30)
const BXH_COOLDOWN_SEC = Math.max(0, parseInt(process.env.BXH_COOLDOWN_SEC, 10) || 30);
const bxhCooldown = new Map();
function onBxhCooldown(userId, guildId) {
    if (!BXH_COOLDOWN_SEC) return false;
    const k = `${guildId}:${userId}`;
    const t = Date.now();
    if (t - (bxhCooldown.get(k) || 0) < BXH_COOLDOWN_SEC * 1000) return true;
    bxhCooldown.set(k, t);
    if (bxhCooldown.size > 2000) for (const [id, at] of bxhCooldown) if (t - at > BXH_COOLDOWN_SEC * 1000) bxhCooldown.delete(id);
    return false;
}

// Tin legit đã xử lý (trong RAM): tránh đếm trùng giữa tin mới và lần quét lúc khởi động
const legitHandled = new Set();
function markLegitHandled(id) {
    if (!id) return true;
    if (legitHandled.has(id)) return false;
    legitHandled.add(id);
    if (legitHandled.size > 5000) legitHandled.delete(legitHandled.values().next().value);
    return true;
}

// Tin legit đã đếm nhưng không react được emoji nào (lưu MongoDB, giữ 200 tin gần nhất)
const noReactKey = (guildId) => `LEGIT_NOREACT_${guildId}`;
const noReactIds = async (guildId) => { const v = await db.getSetting(noReactKey(guildId)).catch(() => null); return Array.isArray(v) ? v : []; };
async function rememberNoReact(guildId, msgId) {
    const ids = await noReactIds(guildId);
    await db.saveSetting(noReactKey(guildId), [...ids, msgId].slice(-200))
        .catch(err => log.warn('LEGIT', 'Không lưu được tin legit chưa react', { guildId, msgId, ...errInfo(err) }));
}

// Xử lý 1 tin legit. Luôn thả đủ emoji theo thứ tự (Zin Yeah Store: 5, còn lại: 3).
//  - Server BẬT đếm (mặc định): +1 vào bộ đếm RIÊNG của server, rồi (nếu rename) đổi tên kênh thành 『✅』𝙑𝙤𝙪𝙘𝙝𝙚𝙨-<số>
//  - Server TẮT đếm (/config legit_dem): chỉ react, không đếm số, không đụng tên kênh
// Trả về số legit vừa đếm, hoặc null nếu không đếm.
async function reactLegit(message, { rename = true, source = 'tin-moi' } = {}) {
    const t0 = Date.now();
    const g = message.guild;
    const ctx = { guild: g.name, guildId: g.id, channelId: message.channel?.id, msgId: message.id, userId: message.author?.id, nguon: source };
    if (!markLegitHandled(message.id)) {
        log.debug('LEGIT', 'Bỏ qua: tin này đã được xử lý rồi (tránh đếm trùng)', ctx);
        return null;
    }

    const counting = isLegitEnabled(g.id);
    let number = null;
    if (counting) {
        try {
            number = await db.nextLegitNumber(C.LEGIT_START, g.id);
        } catch (err) {
            // Lỗi DB không được làm mất reaction: vẫn react, chỉ là không có số
            log.error('LEGIT', 'Không đếm được số legit (lỗi MongoDB), vẫn tiếp tục react', { ...ctx, ...errInfo(err) });
        }
    }

    // Kiểm tra quyền trước khi react để log nói rõ thiếu quyền gì
    const perms = message.channel?.permissionsFor?.(client.user);
    if (perms) {
        const miss = [['ViewChannel', 'View Channel'], ['ReadMessageHistory', 'Read Message History'], ['AddReactions', 'Add Reactions'], ['UseExternalEmojis', 'Use External Emojis']]
            .filter(([f]) => !perms.has(PermissionFlagsBits[f])).map(([, l]) => l);
        if (miss.length) log.warn('LEGIT', `Bot THIẾU quyền trong kênh legit: ${miss.join(', ')}`, { ...ctx, goiy: 'Cấp quyền cho role của bot trong kênh này (hoặc ở danh mục chứa kênh)' });
    }

    const results = [];
    const reactList = emojis.legitConfigured(g.id);   // emoji theo cấu hình của server (/emoji set) hoặc mặc định
    for (const [i, emoji] of reactList.entries()) {
        try {
            await message.react(emoji);
            results.push({ emoji, ok: true });
            log.debug('LEGIT', `react ${i + 1}/${reactList.length} OK`, { ...ctx, emoji });
        } catch (err) {
            // Thường do bot chưa ở server chứa emoji, emoji đã bị xóa, hoặc kênh thiếu quyền Use External Emojis.
            // Dùng /config check_emoji hoặc /config debug để xem. Thử emoji custom dự phòng của vị trí này (nếu có),
            // không được thì BỎ QUA vị trí, không thay bằng emoji thường.
            log.warn('LEGIT', `react ${i + 1}/${reactList.length} THẤT BẠI`, { ...ctx, emoji, ...errInfo(err), goiy: hint(err) });
            const chain = emojis.reactionChain(i, g.id).filter(e => e !== emoji);
            let done = false;
            for (const fb of chain) {
                try {
                    await message.react(fb);
                    results.push({ emoji, ok: true, fallback: fb });
                    log.debug('LEGIT', `react dự phòng OK`, { ...ctx, emoji: fb });
                    done = true;
                    break;
                } catch (err2) {
                    log.warn('LEGIT', 'Emoji dự phòng cũng THẤT BẠI', { ...ctx, emoji: fb, ...errInfo(err2), goiy: hint(err2) });
                }
            }
            if (!done) {
                results.push({ emoji, ok: false, code: err.code });
                log.warn('LEGIT', `Bỏ qua vị trí ${i + 1}`, { ...ctx, emoji });
            }
        }
        await new Promise(r => setTimeout(r, 200));
    }

    // Khách đã có đơn (done / Confirm) thì thả thêm emoji tiền. Quét lúc khởi động bỏ qua (chưa có ngữ cảnh dữ liệu server)
    if (source === 'tin-moi' && moneyEmoji()) {
        try {
            const cust = await db.getCustomer(message.author.id);
            if (cust && (cust.totalOrders > 0 || cust.totalSpent > 0)) await message.react(moneyEmoji());
        } catch (err) {
            log.warn('LEGIT', 'Không thả được emoji tiền cho khách đã mua', { ...ctx, ...errInfo(err), goiy: hint(err) });
        }
    }

    const okN = results.filter(r => r.ok).length;
    // Không thả được cái nào: tin không có dấu reaction, phải ghi nhớ để lần quét khởi động không đếm lại
    if (!okN && counting && number !== null) await rememberNoReact(g.id, message.id);

    const fbN = results.filter(r => r.fallback).length;
    const summary = `react ${okN}/${results.length}${fbN ? ` (${fbN} emoji thay thế)` : ''}${counting ? `, số legit #${number ?? '?'}` : ', tắt đếm'}`;
    (okN === results.length ? log.info : okN ? log.warn : log.error)('LEGIT', `Xong: ${summary}`, { ...ctx, ms: Date.now() - t0 });
    trace(g.id, okN === results.length ? 'ok' : 'loi', summary + ` (user ${message.author?.id})`);

    if (counting && rename && number !== null) scheduleLegitRename(message.channel, number);
    return number;
}

// ==========================================
// QUÉT LẠI KÊNH LEGIT KHI BOT KHỞI ĐỘNG (bù các tin legit mới khi bot đang tắt / đang deploy)
// ==========================================
const LEGIT_SCAN_LIMIT = 100;   // quét tối đa 100 tin mới nhất mỗi kênh (giới hạn của Discord cho 1 lần fetch)
const hasMyReaction = (m) => Boolean(m.reactions?.cache?.some(r => r.me));

async function scanLegitChannel(channel) {
    const msgs = await channel.messages.fetch({ limit: LEGIT_SCAN_LIMIT }).catch(err => {
        log.warn('LEGIT', 'Quét khởi động: không đọc được lịch sử kênh legit', { channelId: channel.id, guildId: channel.guildId, ...errInfo(err), goiy: hint(err) || 'Kiểm tra quyền View Channel + Read Message History' });
        return null;
    });
    if (!msgs) return { reacted: 0, last: null };

    // Tin legit đúng mẫu mà bot CHƯA react, xử lý từ cũ đến mới để số legit đúng thứ tự
    const counted = new Set(await noReactIds(channel.guildId));
    const todo = [...msgs.values()]
        .filter(m => !m.author?.bot && isLegitMessage(m.content) && !hasMyReaction(m) && !counted.has(m.id))
        .sort((a, b) => (a.createdTimestamp || 0) - (b.createdTimestamp || 0));
    const matched = [...msgs.values()].filter(m => !m.author?.bot && isLegitMessage(m.content)).length;
    log.info('LEGIT', 'Quét khởi động: kết quả đọc kênh', { guildId: channel.guildId, channelId: channel.id, doc_duoc: msgs.size, dung_mau: matched, chua_react: todo.length });

    let last = null;
    for (const m of todo) {
        await db.withGuild(channel.guildId, () => db.clearRemindersForBuyer(m.author.id)).catch(() => null);
        const n = await reactLegit(m, { rename: false, source: 'quet-khoi-dong' });
        if (n !== null) last = n;
    }
    // Server bật đếm: đổi tên kênh 1 lần theo số cuối cùng. Server tắt đếm: không đụng tên kênh.
    if (last !== null) scheduleLegitRename(channel, last, { force: true });
    return { reacted: todo.length, last };
}

// Quét kênh legit của TẤT CẢ server (mỗi server 1 kênh). Kênh đặt bằng biến AUTOREACTER_VOUCH cũng được gắn vào đúng server.
async function scanLegitChannels() {
    // Chỉ quét kênh legit của server bot này đang ở và được phép phục vụ (bot kia dùng chung MongoDB thì kênh của nó bị bỏ qua)
    const ids = new Set([...getLegitChannelMap()].filter(([gid]) => profile.guildAllowed(gid) && (!client.guilds.cache.size || client.guilds.cache.has(gid))).map(([, cid]) => cid));
    const fallback = cfg('AUTOREACTER_VOUCH');
    if (fallback) ids.add(fallback);

    const summary = [];
    for (const id of ids) {
        try {
            const channel = await client.channels.fetch(id).catch(err => {
                log.warn('LEGIT', 'Quét khởi động: không lấy được kênh legit', { channelId: id, ...errInfo(err), goiy: hint(err) });
                return null;
            });
            if (!channel?.messages || !channel.guildId) continue;
            const own = getLegitChannelMap().get(channel.guildId);
            if (!own) await setLegitChannel(channel.guildId, channel.id).catch(() => null);   // nhớ kênh legit theo server
            else if (own !== channel.id) continue;   // server này đã có kênh legit riêng khác, bỏ qua kênh dự phòng
            const r = await scanLegitChannel(channel);
            summary.push({ guildId: channel.guildId, channelId: channel.id, counting: isLegitEnabled(channel.guildId), ...r });
        } catch (err) {
            log.error('LEGIT', 'Lỗi khi quét kênh legit lúc khởi động', { channelId: id, ...errInfo(err) });
        }
    }
    for (const s of summary) {
        log.info('LEGIT', `Server ${s.guildId}: ${s.counting ? 'đếm số' : 'chỉ react (tắt đếm)'}, đã react bù ${s.reacted} tin${s.last !== null ? `, số mới nhất ${s.last}` : ''}.`);
    }
    return summary;
}

// Staff/Owner gõ "sold" trong kênh bán hàng. Trả về true nếu đã xử lý.
async function handleSoldMessage(message) {
    if (!checkStaffOrOwner(message.member)) return false;

    const channel = message.channel;
    const account = await db.findAccountByCardChannel(channel.id);
    const channelHasMark = /[✅⌛]/u.test(channel.name || '');
    const inStockCategory = isValidSnowflake(cfg('STOCK_ID', message.guild)) && channel.parentId === cfg('STOCK_ID', message.guild);

    const sctx = { guild: message.guild.name, guildId: message.guild.id, channelId: channel.id, kenh: channel.name, userId: message.author.id };
    log.info('SOLD', 'Nhận lệnh sold', { ...sctx, co_tai_khoan: Boolean(account), kenh_co_dau: channelHasMark, trong_danh_muc_stock: inStockCategory, cha: channel.parentId || '(không có)', STOCK_ID: cfg('STOCK_ID', message.guild) || '(chưa đặt)', SOLD_CATEGORY_ID: cfg('SOLD_CATEGORY_ID', message.guild) || '(chưa đặt)' });

    // Chỉ xử lý ở kênh bán hàng: tránh gõ "sold" nhầm ở kênh khác làm kênh đó bị chuyển danh mục
    if (!account && !channelHasMark && !inStockCategory) {
        log.warn('SOLD', 'Bỏ qua: kênh này không được nhận là kênh bán hàng', { ...sctx, goiy: 'Kênh phải có card tài khoản, hoặc tên có ✅/⌛, hoặc nằm trong danh mục STOCK_ID của server này (STOCK_ID đang là một giá trị chung cho mọi server)' });
        const warnMsg = await message.reply({
            content: '⚠️ Bot không nhận kênh này là kênh bán hàng nên **không xử lý `sold`**.\n' +
                '• Kênh cần có card tài khoản bot đã đăng, hoặc tên kênh có ✅/⌛, hoặc nằm trong danh mục **Kho stock** (`/config set muc:Kho stock`).\n' +
                `• Danh mục Kho stock đang đặt: ${cfg('STOCK_ID', message.guild) ? `<#${cfg('STOCK_ID', message.guild)}>` : '*(chưa đặt)*'} · kênh này đang nằm trong: ${channel.parentId ? `<#${channel.parentId}>` : '*(không có danh mục)*'}`
        }).catch(() => null);
        if (warnMsg) setTimeout(() => warnMsg.delete().catch(() => null), 30_000);
        return true;
    }

    const isOwner = isOwnerId(message.author.id, message.guild);
    if (account?.sellerId && !isOwner && message.author.id !== account.sellerId) {
        await message.reply({
            content: `❌ **Từ chối:** Kênh này do <@${account.sellerId}> tạo. Chỉ người tạo tài khoản này hoặc Owner mới có quyền dùng lệnh \`sold\`!`
        }).catch(() => null);
        return true;
    }

    const problems = [];

    // Chuyển danh mục TRƯỚC, đổi tên SAU (xem ghi chú ở luồng Confirm)
    const soldCatId = await getSoldCategoryId(message.guild);
    const moved = await moveToSoldCategory(channel, soldCatId, message.guild);
    if (moved.moved) {
        log.info('SOLD', 'Đã chuyển kênh sang danh mục Sold', { ...sctx, danhmuc: moved.category?.id });
    } else if (!moved.ok) {
        log.error('SOLD', 'Chuyển kênh sang danh mục Sold THẤT BẠI', { ...sctx, danhmuc: soldCatId || '(chưa đặt)', ...(moved.err ? errInfo(moved.err) : {}), vande: moved.problem, goiy: hint(moved.err) });
        problems.push(moved.problem);
    }
    renameInBackground(channel, toSoldName(channel.name));

    // Khóa nút trên card
    let accName = account?._id || null;
    const messages = await channel.messages.fetch({ limit: 20 }).catch(() => null);
    const cardMsg = messages?.find(m => m.author.id === client.user.id && m.components && m.components.length > 0);
    if (cardMsg) {
        const buyBtn = cardMsg.components[0]?.components?.find(c => c.customId?.startsWith('buy_acc_'));
        if (buyBtn) accName = buyBtn.customId.replace('buy_acc_', '').toLowerCase();
        await cardMsg.edit({ components: [buildCardRow('sold', accName || 'manual', message.guild?.id)] }).catch(() => null);
    }

    // Đã bán ngoài hệ thống: đánh dấu SOLD và xóa thông tin đăng nhập khỏi kho
    if (accName) {
        await db.markAccountSold(accName);
        await db.wipeCredentials(accName);
    }

    await message.delete().catch(() => null);

    const soldEmbed = new EmbedBuilder()
        .setAuthor({
            name: message.guild.name,
            iconURL: message.guild.iconURL({ dynamic: true }) || undefined
        })
        .setDescription(soldEmbedDescription(message.guild))
        .setColor('#2b2d31')
        .setTimestamp();
    await channel.send({ embeds: [soldEmbed] });
    if (problems.length) {
        const m = await channel.send({ content: `⚠️ Đã đánh dấu SOLD nhưng **chưa chuyển được kênh sang danh mục Sold**:\n${problems.map(x => `• ${x}`).join('\n')}` }).catch(() => null);
        if (m) setTimeout(() => m.delete().catch(() => null), 60_000);
    }
    return true;
}

// Owner bấm Xác nhận / Từ chối trong DM yêu cầu /set_qr. customId: qrreq_<ok|no>_<guildId>_<id> (DM không có guild nên guildId nằm trong customId)
async function handleQrRequestButton(interaction) {
    const [, action, guildId, id] = interaction.customId.split('_');
    if (!guildId || !id || !profile.guildAllowed(guildId)) return;
    return db.withGuild(guildId, async () => {
        if (!isOwnerId(interaction.user.id, guildId)) {
            return await interaction.reply({ content: '❌ Chỉ Owner mới được xác nhận yêu cầu này!', flags: EPHEMERAL });
        }
        const guild = client.guilds.cache.get(guildId) || { id: guildId };
        const res = await qrRequests.decideQrRequest({ client, guild, id, approve: action === 'ok', byId: interaction.user.id });
        if (!res.ok) {
            return await interaction.reply({ content: 'ℹ️ Yêu cầu này đã được xử lý trước đó (hoặc đã bị thay bằng yêu cầu mới).', flags: EPHEMERAL });
        }
        // Tin của người bấm đã được cập nhật trong decideQrRequest; thông báo ngắn cho chắc
        await interaction.reply({ content: action === 'ok' ? '✅ Đã xác nhận và lưu thông tin ngân hàng.' : '❌ Đã từ chối yêu cầu.', flags: EPHEMERAL }).catch(() => null);
    });
}

// Quét mỗi phút: yêu cầu /set_qr quá 5 phút chưa ai xác nhận thì chuyển cho Owner kế tiếp
async function runQrRequests() {
    for (const gid of guildIdsToSweep()) {
        await db.withGuild(gid, () => qrRequests.advanceDueQrRequests(client, client.guilds.cache.get(gid) || { id: gid })).catch(err => console.error('[Lỗi quét yêu cầu QR]:', gid, err.message));
    }
}

// .setqr (chỉ Owner): lưu / xem thông tin ngân hàng VietQR giúp người khác, giống /set_qr
async function handleSetQrCommand(message) {
    if (!isOwnerId(message.author.id, message.guild)) {
        return await message.reply({ content: '❌ Lệnh `.setqr` chỉ dành riêng cho Owner!' }).catch(() => null);
    }
    const p = parseSetQr(message.content);
    if (!p) return;
    if (p.error) return await message.reply({ content: `❌ ${p.error}` }).catch(() => null);

    if (p.action === 'view') {
        const qr = await db.getStaffQR(p.userId);
        return await message.reply({
            content: qr ? `🏦 <@${p.userId}>: **${qr.bankName}** · \`${qr.accountNumber}\` · ${qr.bankType}` : `ℹ️ <@${p.userId}> chưa cài thông tin ngân hàng.`,
            allowedMentions: { parse: [] }
        }).catch(() => null);
    }
    await db.saveStaffQR(p.userId, { bankName: p.bankName, accountNumber: p.accountNumber, bankType: p.holder });
    log.info('QR', 'Owner cài VietQR hộ người khác bằng .setqr', { owner: message.author.id, nguoiNhan: p.userId, nganHang: p.bankName });
    await message.reply({
        content: `✅ **Đã cài thông tin VietQR cho <@${p.userId}>!**\n🏦 **Ngân hàng:** ${p.bankName}\n💳 **Số tài khoản:** ${p.accountNumber}\n👤 **Chủ tài khoản:** ${p.holder}\n*Khi khách mua acc do người này đăng, bot sẽ tạo VietQR theo thông tin này.*`,
        allowedMentions: { parse: [] }
    }).catch(() => null);
}

async function handleMessage(message) {
    const guildId = message.guildId || message.guild?.id;
    if (!guildId || message.author?.bot) return;
    if (!profile.guildAllowed(guildId)) return;   // ALLOWED_GUILD_IDS: bỏ qua server lạ
    return db.withGuild(guildId, () => handleMessageInner(message));
}

async function handleMessageInner(message) {
    try {
        if (!message.guild || message.author.bot) return;

        // 1. Lệnh trong ticket: .close (CHỈ Staff/Owner) và .resend. Ticket không bao giờ tự đóng.
        if (profile.has('autobuy')) {
            const cmd = message.content.trim().toLowerCase();
            if (cmd === '.close') return await handleCloseCommand(message);   // ticket trong DB hoặc kênh có chữ "ticket" trong tên
            if (cmd === '.resend' && db.isTicketChannel(message.channel.id)) return await handleResendCommand(message);
            if (/^\.setqr(\s|$)/i.test(cmd)) return await handleSetQrCommand(message);
        }

        // 2. Kênh legit của server: chỉ tin có "+1" và chữ legit / vouch (mọi vị trí, xem isLegitMessage) mới được xử lý (react; server bật đếm thì +1 và đổi tên kênh).
        if (profile.has('legit')) {
            const looksLegit = isLegitMessage(message.content);
            const lctx = { guild: message.guild.name, guildId: message.guild.id, channelId: message.channel.id, msgId: message.id, userId: message.author.id };
            if (isLegitChannel(message.guild.id, message.channel.id)) {
                if (looksLegit) {
                    log.info('LEGIT', 'Nhận tin legit hợp lệ', { ...lctx, noidung: message.content.slice(0, 60) });
                    await db.clearRemindersForBuyer(message.author.id);   // khách đã vouch thì ngừng nhắc
                    if (onLegitCooldown(message.author.id, message.guild.id)) {
                        log.info('LEGIT', `Bỏ qua: người này đang trong thời gian chờ chống spam (${C.LEGIT_COOLDOWN_SEC}s)`, lctx);
                        trace(message.guild.id, 'cooldown', `user ${message.author.id} bị chặn spam ${C.LEGIT_COOLDOWN_SEC}s`);
                    } else {
                        await reactLegit(message);
                    }
                } else if (!message.content && !message.attachments?.size && !message.embeds?.length) {
                    // content rỗng dù người dùng gõ chữ = thường do chưa bật Message Content Intent
                    log.warn('LEGIT', 'Tin trong kênh legit có content RỖNG, bot không đọc được nội dung', { ...lctx, goiy: 'Bật Message Content Intent trong Discord Developer Portal > Bot (bắt buộc)' });
                    trace(message.guild.id, 'skip', 'content rỗng (kiểm tra Message Content Intent)');
                } else {
                    log.debug('LEGIT', 'Bỏ qua: tin trong kênh legit KHÔNG có "+1" kèm chữ legit / vouch', { ...lctx, noidung: (message.content || '').slice(0, 60) });
                    trace(message.guild.id, 'skip', `không đúng mẫu: "${(message.content || '').slice(0, 40)}"`);
                }
            } else if (looksLegit) {
                // Đúng mẫu nhưng sai kênh: nguyên nhân hay gặp nhất khi 1 server không react
                const r = resolveLegitChannel(message.guild.id);
                log.warn('LEGIT', 'Có tin đúng mẫu "+1 legit" nhưng KHÔNG phải kênh legit của server này, bot không react', {
                    ...lctx, kenh_hien_tai: message.channel.id, kenh_legit_cua_server: r.id || '(chưa đặt)', nguon: r.source,
                    goiy: 'Chạy /config set muc:Kênh legit kenh:#kênh ngay trong server này (hoặc /config debug để xem chi tiết)'
                });
                trace(message.guild.id, 'sai-kenh', `tin "+1 legit" ở <#${message.channel.id}> nhưng kênh legit là ${r.id ? `<#${r.id}>` : 'CHƯA ĐẶT'}`);
            }
        }

        // 3. Lệnh tin nhắn "sold"
        if (profile.has('sold') && message.content.trim().toLowerCase() === 'sold') {
            if (await handleSoldMessage(message)) return;
        }

        // 3a. .panel (Staff/Owner): đăng bảng chọn loại ticket kèm 5 nút
        if (profile.has('autobuy') && message.content.trim().toLowerCase() === '.panel') {
            if (!checkStaffOrOwner(message.member)) {
                return await message.reply({ content: '❌ Lệnh `.panel` chỉ dành cho Staff hoặc Owner!' }).catch(() => null);
            }
            await message.channel.send(buildPanelPayload());
            await message.delete().catch(() => null);
            return;
        }

        if (message.content.trim().toLowerCase() === ".help") { await message.channel.send({ embeds: [buildHelpEmbed(message.member)] }); return; }
        // 3b. Lệnh tạo / xóa kênh (Staff/Owner): `.taokenh abc` / `taokenh abc`, `.xoakenh #kenh` / `.xoakenh <id>`
        {
            const raw = message.content.trim();
            const mk = profile.has('sold') ? raw.match(/^(\.?)(taokenh|xoakenh)(?:\s+([\s\S]*))?$/i) : null;
            if (mk) {
                const hasDot = mk[1] === '.';
                const cmdName = mk[2].toLowerCase();
                const rest = (mk[3] || '').trim();
                if (!checkStaffOrOwner(message.member)) {
                    // gõ không dấu chấm mà không đủ quyền thì bỏ qua để khỏi làm phiền chat thường
                    if (hasDot) await message.reply({ content: `❌ Lệnh \`.${cmdName}\` chỉ dành cho Staff hoặc Owner!` }).catch(() => null);
                    if (hasDot) return;
                } else if (cmdName === 'taokenh') {
                    if (!rest) return await message.reply({ content: '⚠️ **Cú pháp:** `.taokenh <tên kênh>`' }).catch(() => null);
                    const picker = buildCategoryPicker(message.guild, message.author.id, rest, '✅・');
                    if (!picker.ok) return await message.reply({ content: picker.msg }).catch(() => null);
                    return await message.reply(picker.payload).catch(() => null);
                } else {
                    const id = parseChannelId(rest.split(/\s+/)[0]);
                    if (!id) return await message.reply({ content: '⚠️ **Cú pháp:** `.xoakenh #kênh` hoặc `.xoakenh <id kênh>`' }).catch(() => null);
                    const target = await message.guild.channels.fetch(id).catch(() => null);
                    if (!target) return await message.reply({ content: '❌ Không tìm thấy kênh đó trong server này.' }).catch(() => null);
                    const isHere = target.id === message.channel.id;
                    const result = await deleteChannel(target, { by: message.author.tag || message.author.username });
                    if (!result.ok) return await message.reply({ content: result.msg }).catch(() => null);
                    if (!isHere) await message.reply({ content: `🗑️ Đã xóa kênh **#${result.name}** (\`${result.id}\`).` }).catch(() => null);
                    return;
                }
            }
        }

        // 3c. Lệnh .done <@khách | id> <số tiền> [số đơn] (Staff/Owner): cộng doanh thu + cập nhật bảng xếp hạng
        if (profile.has('bxh') && /^\.done(\s|$)/i.test(message.content.trim())) {
            if (!checkStaffOrOwner(message.member)) {
                return await message.reply({ content: '❌ Lệnh `.done` chỉ dành cho Staff hoặc Owner!' }).catch(() => null);
            }
            const usage = '⚠️ **Cú pháp:** `.done @khách <số tiền> [số đơn]` (vd: `.done @khách 150k`)';
            const parts = message.content.trim().split(/\s+/).slice(1);
            const um = (parts[0] || '').match(/^<@!?(\d{17,20})>$/) || (parts[0] || '').match(/^(\d{17,20})$/);
            if (!um || !parts[1]) return await message.reply({ content: usage }).catch(() => null);
            if (parts[2] !== undefined && !/^\d+$/.test(parts[2])) return await message.reply({ content: usage }).catch(() => null);

            const result = await processDone({
                channelId: message.channel.id,
                customerId: um[1],
                amountText: parts[1],
                orders: parts[2] !== undefined ? parseInt(parts[2], 10) : 1,
                user: message.author,
                client
            });
            if (!result.ok) return await message.reply({ content: result.msg }).catch(() => null);
            await message.channel.send({ embeds: [result.embed] });
            await refreshLeaderboardMessage(client).catch(err => console.warn('[LEADERBOARD] Không cập nhật được:', err.message));
            return;
        }

        // 3c1. Lệnh .tien @user +số / -số (Staff/Owner): cộng hoặc trừ tiền trong tổng chi tiêu (BXH) của khách
        if (profile.has('bxh') && /^\.tien(\s|$)/i.test(message.content.trim())) {
            if (!checkStaffOrOwner(message.member)) {
                return await message.reply({ content: '❌ Lệnh `.tien` chỉ dành cho Staff hoặc Owner!' }).catch(() => null);
            }
            const usage = '⚠️ **Cú pháp:** `.tien @user 500k` (đặt số tiền), `.tien @user +100k` (cộng) hoặc `.tien @user -50k` (trừ)';
            const parts = message.content.trim().split(/\s+/).slice(1);
            const um = (parts[0] || '').match(/^<@!?(\d{17,20})>$/) || (parts[0] || '').match(/^(\d{17,20})$/);
            const sm = (parts[1] || '').match(/^([+-]?)(.+)$/);
            if (!um || !sm) return await message.reply({ content: usage }).catch(() => null);
            const amount = parseAmount(sm[2]);
            const isSet = !sm[1];
            if (amount < 0 || (amount === 0 && !isSet) || !/\d/.test(sm[2])) return await message.reply({ content: '❌ Số tiền không hợp lệ!' }).catch(() => null);
            const maxAmount = parseInt(process.env.DONE_MAX_AMOUNT, 10) || 100_000_000;
            if (amount > maxAmount) return await message.reply({ content: `❌ Số tiền vượt mức tối đa ${formatVND(maxAmount)} cho một lần (nghi gõ thừa số 0).` }).catch(() => null);
            const sign = sm[1] === '-' ? -1 : 1;
            let before, after;
            if (isSet) {
                before = (await db.getCustomer(um[1]))?.totalSpent ?? 0;
                await db.setCustomerTotal(um[1], amount);
                after = amount;
            } else {
                ({ before, after } = await db.adjustCustomerTotal(um[1], sign * amount));
            }
            log.info('TIEN', isSet ? 'Đặt tiền' : sign > 0 ? 'Cộng tiền' : 'Trừ tiền', { customerId: um[1], amount, truoc: before, sau: after, by: message.author.id });
            const lines = client ? milestones.summaryLines(
                await milestones.applyMilestones(client, um[1], after, { reason: 'lệnh tien' }).catch(() => []), formatVND) : [];
            await message.reply({
                content: `${isSet ? '✏️ Đã đặt tổng chi tiêu của' : `${sign > 0 ? '➕ Đã cộng' : '➖ Đã trừ'} **${formatVND(amount)}** cho`} <@${um[1]}>\n> 💵 Tổng chi tiêu: ${formatVND(before)} → **${formatVND(after)}**` +
                    (sign < 0 && after === 0 && before < amount ? '\n⚠️ Số trừ lớn hơn tổng hiện có nên đã về 0.' : '') +
                    (lines.length ? `\n${lines.join('\n')}` : ''),
                allowedMentions: { parse: [] }
            }).catch(() => null);
            await refreshLeaderboardMessage(client).catch(err => console.warn('[LEADERBOARD] Không cập nhật được:', err.message));
            return;
        }

        // 3c2. Lệnh .nhapbxh (chỉ Owner): dán bảng xếp hạng có sẵn (mỗi dòng <@id> + số tiền) để nhập vào dữ liệu của server này.
        //      ĐẶT tổng chi tiêu của từng khách = số trong bảng (không cộng dồn) nên nhập lại không bị trùng. Không tự cấp role mốc.
        if (profile.has('bxh') && /^\.nhapbxh(\s|$)/i.test(message.content.trim())) {
            if (!isOwnerId(message.author.id, message.guild)) {
                return await message.reply({ content: '❌ Lệnh `.nhapbxh` chỉ dành cho Owner!' }).catch(() => null);
            }
            const body = message.content.trim().replace(/^\.nhapbxh/i, '');
            const { rows, bad } = parseBxhText(body);
            if (!rows.length) {
                return await message.reply({ content: '⚠️ **Cú pháp:** `.nhapbxh` rồi xuống dòng, mỗi dòng 1 khách: `@khách 5.346.010đ` (dán thẳng bảng xếp hạng cũng được; quá 2000 ký tự thì chia làm nhiều tin).' }).catch(() => null);
            }
            const maxAmount = parseInt(process.env.DONE_MAX_AMOUNT, 10) || 100_000_000;
            const tooBig = rows.filter(r => r.amount > maxAmount);
            const okRows = rows.filter(r => r.amount <= maxAmount);
            const changes = [];   // giá trị cũ -> mới, để Owner khôi phục được nếu nhập nhầm (nhập lại số cũ bằng chính lệnh này)
            for (const r of okRows) {
                const before = (await db.getCustomer(r.id))?.totalSpent ?? 0;
                await db.setCustomerTotal(r.id, r.amount);
                if (before !== r.amount) changes.push({ id: r.id, before, after: r.amount });
            }
            log.info('BXH', 'Nhập bảng xếp hạng', { guild: message.guild.id, so_khach: okRows.length, by: message.author.id, thay_doi: changes.map(c => `${c.id}:${c.before}->${c.after}`).join(' ') });
            const changedWithOld = changes.filter(c => c.before > 0);
            await message.reply({ content: `✅ Đã nhập **${okRows.length}** khách vào bảng xếp hạng của server này (tổng ${formatVND(okRows.reduce((a, r) => a + r.amount, 0))}).` +
                (changedWithOld.length ? `\n🔁 Đã ghi đè ${changedWithOld.length} khách có số cũ (lưu trong log): ${changedWithOld.slice(0, 8).map(c => `<@${c.id}> ${formatVND(c.before)}→${formatVND(c.after)}`).join(', ')}${changedWithOld.length > 8 ? '…' : ''}` : '') +
                (tooBig.length ? `\n⚠️ Bỏ qua ${tooBig.length} dòng vượt mức tối đa ${formatVND(maxAmount)} (nghi gõ thừa số 0).` : '') +
                (bad.length ? `\n⚠️ Bỏ qua ${bad.length} dòng không đọc được: ${bad.map(b => `\`${b}\``).join(', ')}` : ''), allowedMentions: { parse: [] } }).catch(() => null);
            await refreshLeaderboardMessage(client).catch(err => console.warn('[LEADERBOARD] Không cập nhật được:', err.message));
            return;
        }

        // 3d. Lệnh .bxh (mọi người): xem bảng xếp hạng top khách mua nhiều nhất (đọc từ collection customers trong MongoDB)
        if (profile.has('bxh') && /^\.bxh\s*$/i.test(message.content.trim())) {
            // Chống spam: mỗi người chỉ gõ được 1 lần / BXH_COOLDOWN_SEC giây (Staff/Owner không bị chặn)
            if (!checkStaffOrOwner(message.member) && onBxhCooldown(message.author.id, message.guild.id)) {
                const warn = await message.reply({ content: `⏳ Bạn gõ \`.bxh\` nhanh quá, chờ ${BXH_COOLDOWN_SEC} giây rồi thử lại nhé!` }).catch(() => null);
                if (warn) setTimeout(() => warn.delete().catch(() => null), 5000);
                return;
            }
            try {
                const board = await message.channel.send(await buildLeaderboardPayload(message.guild));
                // Lỗi lưu ID không được báo là "không lấy được bảng" vì bảng đã gửi rồi
                await rememberLeaderboardMessage(message.guild.id, board).catch(err => console.warn('[LEADERBOARD] Không lưu được ID bảng:', err.message));
            } catch (err) {
                console.warn('[LEADERBOARD] Lỗi lệnh .bxh:', err.message);
                await message.reply({ content: '❌ Không lấy được bảng xếp hạng, thử lại sau nhé!' }).catch(() => null);
            }
            return;
        }

        // 4. Lệnh .vietqr
        if (profile.has('autobuy') && /^\.vietqr\b/i.test(message.content.trim())) {
            if (!checkStaffOrOwner(message.member)) {
                return await message.reply({ content: '❌ Lệnh `.vietqr` chỉ dành cho Staff hoặc Owner!' }).catch(() => null);
            }
            const rawArgs = message.content.trim().slice(7).trim();
            const match = rawArgs.match(/^(\S+)(?:\s+(.*))?$/);
            if (!match) {
                return await message.reply({ content: '⚠️ **Cú pháp:** `.vietqr ( số tiền ) ( ghi chú )`' }).catch(() => null);
            }

            const rawPrice = match[1];
            const note = match[2] && match[2].trim() ? match[2].trim() : generateTransferMemo();
            const amount = parseAmount(rawPrice);
            const amountText = amount > 0 ? formatVND(amount) : rawPrice;

            const staffQR = await db.getStaffQR(message.author.id);
            if (!staffQR || !staffQR.bankName || !staffQR.accountNumber) {
                if (isOwnerId(message.author.id, message.guild) && process.env.LINK_QR) {
                    const ownerEmbed = new EmbedBuilder()
                        .setTitle(`💳 THANH TOÁN: OWNER SHOP`)
                        .setColor('#00FFAA')
                        .setDescription(`💰 **Số tiền:** \`${amountText}\`\n📝 **Nội dung:** \`${note}\``)
                        .setImage(process.env.LINK_QR)
                        .setFooter({ text: profile.current().name })
                        .setTimestamp();
                    return await message.channel.send({ embeds: [ownerEmbed] });
                }
                return await message.reply({
                    content: `❌ <@${message.author.id}> chưa cài đặt thông tin ngân hàng! Vui lòng dùng lệnh \`/set_qr\` trước.`
                }).catch(() => null);
            }

            const qrImageUrl = buildVietQRUrl(staffQR.bankName, staffQR.accountNumber, amount, note, staffQR.bankType);
            const qrEmbed = new EmbedBuilder()
                .setTitle(`💳 THANH TOÁN VIETQR: ${staffQR.bankName}`)
                .setColor('#00FFAA')
                .setDescription(
                    `👤 **Chủ tài khoản:** \`${staffQR.bankType || 'N/A'}\`\n` +
                    `🏦 **Ngân hàng:** \`${staffQR.bankName}\`\n` +
                    `🔢 **Số tài khoản:** \`${staffQR.accountNumber}\`\n` +
                    `💰 **Số tiền:** \`${amountText}\`\n` +
                    `📝 **Nội dung:** \`${note}\``
                )
                .setFooter({ text: `${profile.current().name} • VietQR` })
                .setTimestamp();
            const qrImg = await prepareQrImage(qrImageUrl, { lenh: '.vietqr', user: message.author.id });
            if (qrImg.imageUrl) qrEmbed.setImage(qrImg.imageUrl);
            try {
                await message.channel.send({ embeds: [qrEmbed], files: qrImg.files });
            } catch (sendErr) {
                log.warn('QR', 'Gửi .vietqr kèm ảnh lỗi, thử lại bằng link', { loi: sendErr.message, kenh: message.channel.id });
                if (qrImg.files.length && qrImageUrl) { try { qrEmbed.setImage(new URL(qrImageUrl).href); } catch (e) { qrEmbed.setImage(null); } }
                await message.channel.send({ embeds: [qrEmbed] }).catch(err => log.warn('QR', 'Không gửi được .vietqr', { loi: err.message }));
            }
            return;
        }

        // 5. Lệnh .av
        if (/^\.av(\s+|$)/i.test(message.content.trim())) {
            let targetUser = message.mentions.users.first();
            if (!targetUser) {
                const rawArgs = message.content.trim().slice(3).trim();
                if (/^\d{17,20}$/.test(rawArgs)) targetUser = await client.users.fetch(rawArgs).catch(() => null);
            }
            if (!targetUser) targetUser = message.author;

            const avatarUrl = targetUser.displayAvatarURL({ size: 1024, forceStatic: false });
            const avEmbed = new EmbedBuilder()
                .setTitle(`🖼️ Avatar của ${targetUser.username}`)
                .setColor('#00FFAA')
                .setImage(avatarUrl)
                .setFooter({ text: `Yêu cầu bởi ${message.author.username}` })
                .setTimestamp();
            const avRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setLabel('Mở Ảnh Gốc').setURL(avatarUrl).setStyle(ButtonStyle.Link).setEmoji('🔍')
            );
            await message.channel.send({ embeds: [avEmbed], components: [avRow] });
            return;
        }

        // 6. Sticky message (đọc từ cache trong RAM, không hỏi database mỗi tin nhắn)
        const stickyContent = stickyCache.get(message.channel.id);
        if (stickyContent) {
            const state = stickyState.get(message.channel.id) || { lastStickyMsgId: null, isSending: false };
            if (!state.isSending) {
                state.isSending = true;
                stickyState.set(message.channel.id, state);
                try {
                    if (state.lastStickyMsgId) {
                        const oldMsg = await message.channel.messages.fetch(state.lastStickyMsgId).catch(() => null);
                        if (oldMsg) await oldMsg.delete().catch(() => null);
                    }
                    const stickyEmbed = new EmbedBuilder()
                        .setColor('#00FFAA')
                        .setDescription(stickyContent)
                        .setFooter({ text: '📌 Tin nhắn ghim tự động' });
                    const newStickyMsg = await message.channel.send({ embeds: [stickyEmbed] }).catch(() => null);
                    if (newStickyMsg) state.lastStickyMsgId = newStickyMsg.id;
                } finally {
                    state.isSending = false;
                    stickyState.set(message.channel.id, state);
                }
            }
        }
    } catch (err) {
        log.error('MSG', 'Lỗi khi xử lý tin nhắn', { guildId: message.guild?.id, channelId: message.channel?.id, msgId: message.id, ...errInfo(err) });
        console.error(err);
    }
}

// ==========================================
// SỰ KIỆN & KHỞI ĐỘNG
// ==========================================
client.on('interactionCreate', handleInteraction);
client.on('messageCreate', handleMessage);

// ---- Log kết nối / sự kiện hệ thống (giúp debug khi bot "im lặng" ở 1 server) ----
client.on(Events.Warn || 'warn', m => log.warn('GATEWAY', String(m)));
client.on(Events.Error || 'error', err => log.error('GATEWAY', 'Lỗi client', errInfo(err)));
client.on(Events.ShardDisconnect || 'shardDisconnect', (ev, id) => log.warn('GATEWAY', 'Shard mất kết nối', { shard: id, code: ev?.code }));
client.on(Events.ShardReconnecting || 'shardReconnecting', id => log.warn('GATEWAY', 'Shard đang kết nối lại', { shard: id }));
client.on(Events.ShardResume || 'shardResume', (id, n) => log.info('GATEWAY', 'Shard đã kết nối lại', { shard: id, bo_lo: n }));
client.rest.on('rateLimited', info => log.warn('RATELIMIT', 'Bị Discord giới hạn tốc độ', {
    method: info.method, route: info.route, timeout_ms: info.timeToReset, global: info.global, limit: info.limit
}));

async function logGuildDiagnostics(guild, title = 'Chẩn đoán server') {
    try {
        const d = await diagnoseGuild(client, guild);
        log.info('CHANDOAN', title, {
            guild: d.guildName, guildId: d.guildId, kenh_legit: d.legit.id || '(chưa đặt)', nguon: d.legit.source,
            dem_so: d.legit.counting, quyen: Object.entries(d.legit.perms).map(([k, v]) => `${k}:${v ? 'ok' : 'THIEU'}`).join(',') || '-',
            emoji_thay: d.emojis.filter(e => !e.custom || e.visible).length + '/' + d.emojis.length,
            moc_role: d.milestones.tiers, manage_roles: d.milestones.manageRoles
        });
        for (const p of d.problems) log.warn('CHANDOAN', p.replace(/\*\*/g, '').replace(/`/g, ''), { guild: d.guildName, guildId: d.guildId });
        for (const n of d.notes) log.info('CHANDOAN', n, { guild: d.guildName, guildId: d.guildId });
        return d;
    } catch (err) {
        log.error('CHANDOAN', 'Không chẩn đoán được server', { guildId: guild.id, ...errInfo(err) });
        return null;
    }
}

client.on(Events.GuildCreate || 'guildCreate', guild => {
    log.info('GUILD', 'Bot được thêm vào server', { guild: guild.name, guildId: guild.id, members: guild.memberCount });
    logGuildDiagnostics(guild, 'Chẩn đoán server mới');
});
client.on(Events.GuildDelete || 'guildDelete', guild => log.warn('GUILD', 'Bot rời / bị kick khỏi server', { guild: guild.name, guildId: guild.id }));

client.on(Events.ChannelDelete || 'channelDelete', async channel => {
    try {
        await db.withGuild(channel.guildId, () => handleCancelTicket(channel.id));
    } catch (err) {
        console.error('[LỖI CHANNEL DELETE TICKET]:', err);
    }
});

client.once(Events.ClientReady || 'ready', async () => {
    emojis.setEmojiChecker(id => client.emojis.cache.has(id));   // emoji bot không thấy: nút / chữ dùng emoji thường, reaction legit bỏ qua (xem /emoji check)
    if (client.guilds?.cache) setGuildResolver(id => client.guilds.cache.get(id));   // cấu hình riêng từng server
    console.log(`🤖 Bot đã kết nối: ${client.user.tag}`);
    log.info('READY', 'Bot sẵn sàng', {
        bot: client.user.tag, so_server: client.guilds.cache.size, log_level: process.env.LOG_LEVEL || 'debug',
        servers: [...client.guilds.cache.values()].map(g => `${g.name}(${g.id})`).join(' | ')
    });

    const versionInfo = await syncBotVersion(client).catch(err => { log.warn('VERSION', 'Không cập nhật được mô tả version', { loi: err.message }); return null; });
    // Có bản mới (code đổi nên version tăng) thì báo embed vào kênh thông báo: version hiện tại, version trước, nội dung cập nhật
    await announceUpdate(client, versionInfo).catch(err => log.warn('UPDATE', 'Không gửi được thông báo cập nhật', { loi: err.message }));

    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
    try {
        await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), { body: commandsJson });
        console.log('✅ Đã nạp Slash Commands thành công!');
    } catch (err) {
        console.error('❌ Lỗi khi nạp Slash Commands:', err);
    }

    log.info('READY', `Chế độ bot: ${profile.current().id}`, { autobuy: profile.has('autobuy'), sold: profile.has('sold'), bxh: profile.has('bxh'), legit: profile.has('legit'), dem_legit_mac_dinh: profile.defaultLegitCount(), chi_server: profile.allowedGuilds().join(',') || '(tất cả)' });
    if (profile.has('autobuy')) await reconcileOnStartup();
    for (const g of client.guilds.cache.values()) await logGuildDiagnostics(g);
    if (profile.has('legit')) await scanLegitChannels().catch(err => console.error('[LỖI QUÉT LEGIT]:', err));
    if (profile.has('bxh')) await refreshLeaderboardMessage(client).catch(() => null);   // bảng xếp hạng luôn khớp dữ liệu sau mỗi lần khởi động
    if (profile.has('bxh')) setInterval(() => refreshLeaderboardMessage(client).catch(err => console.warn('[LEADERBOARD] Không cập nhật được:', err.message)), 60 * 60 * 1000);   // tự cập nhật mỗi 1 giờ
    if (profile.has('autobuy')) setInterval(() => runQrRequests().catch(err => console.error('[Lỗi quét yêu cầu QR]:', err.message)), 60_000);
    if (profile.has('autobuy')) log.info('PAYOS', 'payOS sẵn sàng: seller nào đã /payos set (hoặc Owner có PAYOS_* trong env) thì đơn dùng QR payOS, còn lại dùng VietQR + Confirm tay');
    if (profile.has('autobuy')) setInterval(() => runPayosChecks().catch(err => console.error('[Lỗi quét payOS]:', err.message)), Math.max(3, parseInt(process.env.PAYOS_POLL_SEC, 10) || 5) * 1000);
    if (profile.has('autobuy')) setInterval(() => runAutoCloseTickets().catch(err => console.error('[Lỗi quét tự đóng ticket]:', err.message)), 60_000);
    if (profile.has('autobuy')) setInterval(() => runVouchReminders().catch(err => console.error('[Lỗi quét nhắc vouch]:', err.message)), 60_000);
});

function assertConfig() {
    const missing = ['DISCORD_TOKEN', 'CLIENT_ID', 'OWNER_ID'].filter(k => !process.env[k]);
    if (!(process.env.MONGODB_URI || process.env.MONGO_URL)) missing.push('MONGODB_URI');
    if (!process.env.DATA_ENCRYPTION_KEY || process.env.DATA_ENCRYPTION_KEY.length < 16) {
        missing.push('DATA_ENCRYPTION_KEY (tối thiểu 16 ký tự)');
    }
    if (missing.length) {
        console.error(`❌ Thiếu biến môi trường: ${missing.join(', ')}`);
        process.exit(1);
    }
}

async function main() {
    assertConfig();
    await db.connect();
    await loadConfig();
    for (const s of await db.getSettingsWithPrefix('STICKY_')) {
        stickyCache.set(s._id.slice('STICKY_'.length), s.value);
    }
    await client.login(process.env.DISCORD_TOKEN);
}

process.on('unhandledRejection', err => { log.error('PROCESS', 'unhandledRejection', errInfo(err)); console.error(err); });
process.on('uncaughtException', err => { log.error('PROCESS', 'uncaughtException', errInfo(err)); console.error(err); });

if (require.main === module) {
    main().catch(err => {
        console.error('❌ Không thể khởi động bot:', err.message);
        process.exit(1);
    });
}

module.exports = {
    client, handleInteraction, handleMessage, handleCancelTicket, closeTicketChannel, runAutoCloseTickets,
    runVouchReminders, runPayosChecks, reconcileOnStartup, logGuildDiagnostics, scanLegitChannels, resendCredentials, toSoldName, toPendingName, toAvailableName
};
