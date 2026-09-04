const nodemailer = require('nodemailer');

/**
 * Reads SMTP settings from the environment. Real email sending needs
 * these set on the server (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS,
 * SMTP_FROM) - any real provider works (Gmail, SendGrid, Mailgun,
 * your host's own mail server). Until those are set, this falls back
 * to printing the email to the server log instead of sending it, so
 * the reset flow can still be tested end-to-end without needing real
 * mail credentials configured yet.
 */
function getTransport() {
    if (!process.env.SMTP_HOST) {
        return null;
    }
    return nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || '587', 10),
        secure: process.env.SMTP_PORT === '465',
        auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
}

async function sendPasswordResetEmail(toEmail, resetUrl) {
    const transport = getTransport();
    const subject = 'Royal Nest SMS - Password Reset';
    const body = `A password reset was requested for this account.\n\nClick the link below to set a new password. This link expires in 1 hour and can only be used once.\n\n${resetUrl}\n\nIf you didn't request this, you can safely ignore this email - your password will not change.`;

    if (!transport) {
        // Not configured yet - log it clearly instead of failing, so
        // the reset flow is still fully testable.
        console.log('\n=== SMTP not configured - password reset email would have been sent ===');
        console.log(`To: ${toEmail}`);
        console.log(`Subject: ${subject}`);
        console.log(`Reset link: ${resetUrl}`);
        console.log('=== Set SMTP_HOST (and related) environment variables to send this for real ===\n');
        return { sent: false, reason: 'smtp_not_configured' };
    }

    // Verbose, deliberately - during the pilot, the whole point of
    // this log line is to make an otherwise invisible "why didn't
    // Gmail get this" question answerable from `docker compose logs`
    // alone, without needing to reproduce the issue with extra
    // debugging first. Never logs the SMTP password itself.
    const startedAt = Date.now();
    console.log(`[email] Sending password reset to ${toEmail} via ${process.env.SMTP_HOST}:${process.env.SMTP_PORT || 587} (secure=${process.env.SMTP_PORT === '465'}, auth user=${process.env.SMTP_USER || '(none)'}, from=${process.env.SMTP_FROM || 'no-reply@royalnest.co.zw'})...`);

    try {
        const info = await transport.sendMail({
            from: process.env.SMTP_FROM || 'no-reply@royalnest.co.zw',
            to: toEmail,
            subject,
            text: body,
        });
        const elapsedMs = Date.now() - startedAt;
        // `info` is what actually tells you whether the receiving mail
        // server took the message or not - a successful `sendMail()`
        // call only means it was handed off; `accepted` / `rejected`
        // and the raw `response` line are what a provider like Gmail
        // actually said back, including a soft rejection or greylist
        // notice that wouldn't otherwise show up anywhere.
        console.log(`[email] SMTP accepted the request in ${elapsedMs}ms. messageId=${info.messageId}`);
        console.log(`[email] accepted=${JSON.stringify(info.accepted)} rejected=${JSON.stringify(info.rejected)} pending=${JSON.stringify(info.pending || [])}`);
        console.log(`[email] Raw server response: ${info.response}`);
        if (info.rejected && info.rejected.length > 0) {
            console.log(`[email] WARNING: the receiving server rejected ${toEmail} even though sendMail() didn't throw - this is the "looks fine but never arrives" case.`);
        }
        return { sent: true, info };
    } catch (err) {
        const elapsedMs = Date.now() - startedAt;
        // Logged in full deliberately, not just err.message - SMTP
        // errors carry the real diagnostic detail in .code,
        // .responseCode, and .response (the mail server's own reason
        // text), which a generic message alone would hide.
        console.log(`[email] FAILED sending to ${toEmail} after ${elapsedMs}ms.`);
        console.log(`[email] error.message: ${err.message}`);
        console.log(`[email] error.code: ${err.code || '(none)'}`);
        console.log(`[email] error.command: ${err.command || '(none)'}`);
        console.log(`[email] error.responseCode: ${err.responseCode || '(none)'}`);
        console.log(`[email] error.response: ${err.response || '(none)'}`);
        // Re-thrown deliberately (this used to fail silently) - a
        // password reset request that couldn't actually send an email
        // should not report success to the person who requested it.
        throw err;
    }
}

module.exports = { sendPasswordResetEmail };
