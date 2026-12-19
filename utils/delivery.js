// Giao thông tin tài khoản cho khách qua DM: ảnh stock, embed thông tin, nút link kênh hướng dẫn (tách từ index.js).
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder } = require('discord.js');
const cardGif = require('./cardGif');
const { parsePrice: cardRendererParsePrice } = require('./cardRenderer');
const profile = require('./profile');
const { cfg } = require('./runtime');

// Giá trị cấu hình (số/ID kênh) hoặc chuỗi thường: ID 17-20 số thì thành mention kênh
function formatRef(val, placeholder) {
    if (!val || !String(val).trim()) return placeholder;
    const str = String(val).trim();
    if (/^\d{17,20}$/.test(str)) return `<#${str}>`;
    return str;
}

function createDelivery({ client, vouchChannelRef }) {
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

    return { displayUsername, renderAccountCard, buildGuideButtons, buildCredentialsEmbed, sendCredentialsDM };
}

module.exports = { createDelivery, formatRef };
