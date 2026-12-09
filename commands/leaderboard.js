const {
    SlashCommandBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle
} = require('discord.js');
const db = require('../utils/db');
const { formatVND } = require('../utils/money');

const refreshRow = () => new ActionRowBuilder().addComponents(
    new ButtonBuilder()
        .setCustomId('btn_refresh_leaderboard')
        .setLabel('Làm mới')
        .setEmoji('🔄')
        .setStyle(ButtonStyle.Primary)
);

// Dựng Embed + nút cho bảng xếp hạng (đọc từ MongoDB)
async function buildLeaderboardPayload(guild) {
    const top = await db.getTopCustomers(10);

    if (top.length === 0) {
        const emptyEmbed = new EmbedBuilder()
            .setAuthor({ name: `${require('../utils/profile').brand()} • Bảng Xếp Hạng Khách Hàng`, iconURL: guild?.iconURL() || undefined })
            .setTitle('🏆 TOP KHÁCH HÀNG THÂN THIẾT')
            .setColor('#FFD700')
            .setDescription('📊 Hiện tại chưa có dữ liệu giao dịch nào được ghi nhận!')
            .setFooter({ text: 'Dữ liệu cập nhật theo thời gian thực' })
            .setTimestamp();
        return { embeds: [emptyEmbed], components: [refreshRow()] };
    }

    const medalIcons = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
    const lines = top.map((c, index) => {
        const medal = medalIcons[index] || `**#${index + 1}**`;
        return `${medal} <@${c._id}> • **${formatVND(c.totalSpent)}** (${c.totalOrders} đơn)`;
    });

    const embed = new EmbedBuilder()
        .setAuthor({ name: `${require('../utils/profile').brand()} • Bảng Xếp Hạng Khách Hàng`, iconURL: guild?.iconURL() || undefined })
        .setTitle('🏆 TOP KHÁCH HÀNG THÂN THIẾT')
        .setColor('#FFD700')
        .setDescription(
            `Dưới đây là danh sách những khách hàng mua nhiều nhất tại shop:\n\n` +
            lines.join('\n\n')
        )
        .setFooter({
            text: `Cảm ơn tất cả quý khách đã luôn tin tưởng và ủng hộ ${require('../utils/profile').brand()}! • Bảng tự cập nhật khi có đơn mới và mỗi 1 giờ`
        })
        .setTimestamp();

    return { embeds: [embed], components: [refreshRow()] };
}

// Tự sửa TẤT CẢ tin nhắn bảng xếp hạng (mỗi server 1 tin: tin mới nhất từ .bxh hoặc /leaderboard) mỗi khi có đơn mới, khi khởi động và mỗi 1 giờ.
// Trả về true nếu cập nhật được ít nhất 1 bảng.
const LB_PREFIX = 'LEADERBOARD_MESSAGE';

// Nhớ bảng mới đăng (thay bảng cũ của server đó): chỉ tin này được tự cập nhật về sau.
async function rememberLeaderboardMessage(guildId, message) {
    await db.saveSetting(`${LB_PREFIX}_${guildId}`, { channelId: message.channelId || message.channel.id, messageId: message.id });
    // Khóa cũ không có ID server thuộc server chính: xóa để bảng cũ không còn được cập nhật song song
    if (guildId === db.MAIN_GUILD_ID) await db.saveSetting(LB_PREFIX, null);
}
async function refreshLeaderboardMessage(client) {
    const refs = await db.getSettingsWithPrefix(LB_PREFIX);   // gồm khóa cũ LEADERBOARD_MESSAGE và LEADERBOARD_MESSAGE_<serverId>
    const scoped = db.currentGuildId();                        // đang trong 1 server (vd sau .done): chỉ sửa bảng của server đó
    const seen = new Set();
    let updated = false;
    for (const doc of refs) {
        const ref = doc.value;
        if (!ref || !ref.channelId || !ref.messageId || seen.has(ref.messageId)) continue;
        // Khóa dạng LEADERBOARD_MESSAGE_<serverId> (khóa cũ không có ID = server chính). Bảng của server mà bot này không ở
        // (vd bot kia dùng chung MongoDB) thì bỏ qua, tuyệt đối không xóa tham chiếu của nó.
        const keyGuild = String(doc._id).slice(LB_PREFIX.length).replace(/^_/, '') || db.MAIN_GUILD_ID;
        if (client.guilds?.cache?.size && !client.guilds.cache.has(keyGuild)) continue;
        seen.add(ref.messageId);
        try {
            const channel = await client.channels.fetch(ref.channelId);
            const guildId = channel.guild?.id || channel.guildId;
            if (scoped && guildId !== scoped) continue;
            const message = await channel.messages.fetch(ref.messageId);
            // Mỗi bảng đọc dữ liệu khách của ĐÚNG server chứa nó
            const payload = await db.withGuild(guildId, () => buildLeaderboardPayload(channel.guild));
            await message.edit(payload);
            updated = true;
        } catch (err) {
            // Tin nhắn / kênh đã bị xóa: quên bảng này. Lỗi tạm thời (mạng, rate limit...): giữ lại để lần sau thử tiếp.
            if (err && (err.code === 10008 || err.code === 10003)) await db.saveSetting(doc._id, null).catch(() => null);
            else console.warn(`[LEADERBOARD] Không sửa được bảng ${ref.messageId}:`, err?.message);
        }
    }
    return updated;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('leaderboard')
        .setDescription('Bảng xếp hạng Top khách hàng mua nhiều nhất'),

    buildLeaderboardPayload,
    refreshLeaderboardMessage,
    rememberLeaderboardMessage,

    async execute(interaction) {
        await interaction.deferReply();
        const message = await interaction.editReply(await buildLeaderboardPayload(interaction.guild));
        await rememberLeaderboardMessage(interaction.guildId, message);
    }
};
