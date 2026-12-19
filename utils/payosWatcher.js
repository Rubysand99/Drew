// payOS: kênh riêng từng seller, bot tự kiểm tra thanh toán và tự giao acc.
// Tách khỏi index.js: createPayosWatcher nhận những thứ phụ thuộc vào bot (client, handleConfirm, danh sách server cần quét).
const db = require('./db');
const C = require('./constants');
const payos = require('./payos');
const { formatVND } = require('./money');
const { isValidSnowflake } = require('./permissions');
const { log, errInfo } = require('./logger');

function createPayosWatcher({ client, handleConfirm, guildIdsToSweep }) {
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

    return { payosCredsFor, cancelPayosLink, checkPayosTicket, runPayosChecks };
}

module.exports = { createPayosWatcher };
