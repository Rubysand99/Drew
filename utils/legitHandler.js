// Auto react / đếm legit và quét lại kênh legit khi khởi động (tách từ index.js).
// createLegitHandler nhận client của bot; các hàm trả về dùng đúng như trước khi tách.
const { PermissionFlagsBits } = require('discord.js');
const db = require('./db');
const C = require('./constants');
const profile = require('./profile');
const emojis = require('./emojis');
const { cfg, isLegitEnabled, getLegitChannelMap } = require('./runtime');
const { setLegitChannel } = require('./config');
const { scheduleLegitRename, isLegitMessage } = require('./legit');
const { log, errInfo, hint, trace } = require('./logger');
const { moneyEmoji } = require('./doneRewards');

function createLegitHandler({ client }) {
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

    return { onLegitCooldown, reactLegit, scanLegitChannel, scanLegitChannels };
}

module.exports = { createLegitHandler };
