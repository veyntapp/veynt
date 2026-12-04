// Email: sending through Resend's HTTP API, and the message templates.

import { esc } from './util.js';

export async function sendEmail(env, { to, subject, html, text, headers }) {
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is not set');
  const res = await fetch(env.RESEND_URL || 'https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: env.EMAIL_FROM || 'Veynt <alerts@veynt.app>',
      to: [to],
      reply_to: env.REPLY_TO || 'veyntapp@gmail.com',
      subject,
      html,
      text,
      headers,
    }),
  });
  if (!res.ok) throw new Error(`email failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

const COLORS = { danger: '#d93f45', warning: '#c27c0e', ok: '#1f9d6b' };

function layout({ heading, intro, bodyHtml, footerHtml }) {
  return `<!doctype html><html><body style="margin:0;background:#f4f6f8;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1b2430">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;border:1px solid #e3e8ee">
<tr><td style="padding:22px 26px 6px;font-weight:700;letter-spacing:.14em;font-size:14px;color:#0b0f14">VEYNT</td></tr>
<tr><td style="padding:6px 26px 4px"><h1 style="margin:0;font-size:20px;line-height:1.3">${heading}</h1>${intro ? `<p style="margin:8px 0 0;color:#4a5665;font-size:15px;line-height:1.5">${intro}</p>` : ''}</td></tr>
<tr><td style="padding:14px 26px 22px">${bodyHtml}</td></tr>
<tr><td style="padding:16px 26px 22px;border-top:1px solid #e3e8ee;color:#6b7684;font-size:12.5px;line-height:1.55">${footerHtml}</td></tr>
</table></td></tr></table></body></html>`;
}

const button = (href, label) =>
  `<a href="${esc(href)}" style="display:inline-block;background:#3ddc97;color:#062a1b;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:8px;font-size:15px">${esc(label)}</a>`;

const standardFooter = (links) =>
  `Veynt is read-only: it never asks for keys, signatures or a wallet connection. Alerts are information, not financial advice, and can be late or missed.<br>
<a href="${esc(links.manage)}" style="color:#1f9d6b">Manage alerts</a> · <a href="${esc(links.pause)}" style="color:#1f9d6b">Pause all emails</a> · <a href="https://veynt.app/privacy/" style="color:#1f9d6b">Privacy</a>`;

const listHeaders = (links) => ({
  'List-Unsubscribe': `<${links.pause}>`,
  'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
});

export function verifyEmail(verifyUrl) {
  return {
    subject: 'Confirm your Veynt Pro alerts',
    html: layout({
      heading: 'Confirm your email',
      intro: 'Click below to turn on 24/7 email alerts for the wallets you added. The link works for 24 hours.',
      bodyHtml: `${button(verifyUrl, 'Confirm and turn on alerts')}<p style="color:#6b7684;font-size:13px;margin:16px 0 0">Didn't sign up? Ignore this email and nothing happens.</p>`,
      footerHtml: 'Veynt Pro (beta) · veynt.app',
    }),
    text: `Confirm your Veynt Pro alerts: ${verifyUrl}\n\nThe link works for 24 hours. Didn't sign up? Ignore this email.`,
  };
}

export function magicLinkEmail(manageUrl) {
  return {
    subject: 'Your Veynt Pro link',
    html: layout({
      heading: 'Manage your Veynt Pro alerts',
      intro: 'You (or someone with your email) asked to sign up again. Your alerts are already set up. Use this link to change wallets or settings.',
      bodyHtml: button(manageUrl, 'Manage alerts'),
      footerHtml: 'Veynt Pro (beta) · veynt.app',
    }),
    text: `Manage your Veynt Pro alerts: ${manageUrl}`,
  };
}

export function welcomeEmail({ status, wallets, links, waitlistPos }) {
  const list = wallets.map((w) => `<li style="margin:2px 0"><code>${esc(w.address)}</code>${w.label ? ` (${esc(w.label)})` : ''}</li>`).join('');
  if (status === 'waitlist') {
    return {
      subject: "You're on the Veynt Pro waitlist",
      html: layout({
        heading: "You're on the waitlist",
        intro: `The Pro beta is full right now. You're number ${waitlistPos} in line, and we'll email you the moment your spot opens.`,
        bodyHtml: `<p style="margin:0;font-size:14px;color:#4a5665">Wallets saved:</p><ul style="padding-left:18px;font-size:13px">${list}</ul>${button(links.manage, 'Manage your signup')}`,
        footerHtml: standardFooter(links),
      }),
      text: `You're number ${waitlistPos} on the Veynt Pro waitlist. Manage: ${links.manage}`,
      headers: listHeaders(links),
    };
  }
  return {
    subject: 'Veynt Pro is now watching your wallets',
    html: layout({
      heading: "You're in. Veynt is watching 24/7.",
      intro: "We'll email you if a position gets close to liquidation, if prices are heading toward your liquidation price, if interest is wearing down your safety margin, or if a protocol changes the rules on something you hold.",
      bodyHtml: `<p style="margin:0;font-size:14px;color:#4a5665">Watching:</p><ul style="padding-left:18px;font-size:13px">${list}</ul>${button(links.manage, 'Change wallets or alert levels')}`,
      footerHtml: standardFooter(links),
    }),
    text: `Veynt Pro is now watching: ${wallets.map((w) => w.address).join(', ')}\nManage: ${links.manage}`,
    headers: listHeaders(links),
  };
}

/** When and how the data behind an alert was read, so nobody mistakes 5-minute checks for continuous monitoring. */
export function checkNote(checkedAt) {
  const t = new Date(checkedAt);
  const when = `${t.toISOString().slice(11, 16)} UTC on ${t.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}`;
  return `Checked at ${when}. Veynt checks every 5 minutes, not continuously. Positions are read on-chain through public RPCs at the protocols' own oracle prices; market prices come from DefiLlama. Figures other than the protocol's health factor are estimates.`;
}

export function alertEmail(alerts, links, { checkedAt = null } = {}) {
  const rank = { danger: 2, warning: 1, ok: 0 };
  const sorted = [...alerts].sort((a, b) => rank[b.level] - rank[a.level]);
  const top = sorted[0];
  const more = sorted.length > 1 ? ` (+${sorted.length - 1} more)` : '';
  const items = sorted
    .map(
      (a) => `<div style="border-left:4px solid ${COLORS[a.level] || COLORS.warning};padding:10px 14px;margin:0 0 12px;background:#f8fafb;border-radius:6px">
<div style="font-weight:600;font-size:15px;margin-bottom:4px">${esc(a.title)}</div>
<div style="font-size:14px;color:#3a4553;line-height:1.5">${esc(a.message)}</div>
${a.url ? `<div style="margin-top:8px"><a href="${esc(a.url)}" style="color:#1f9d6b;font-size:13.5px">${esc(a.linkLabel || 'Open position')} ↗</a></div>` : ''}</div>`,
    )
    .join('');
  return {
    subject: `${top.title}${more}`,
    html: layout({
      heading: top.level === 'danger' ? 'Action may be needed' : 'Heads up',
      intro: '',
      bodyHtml: items + (checkedAt ? `<p style="color:#6b7684;font-size:12.5px;line-height:1.5;margin:4px 0 0">${esc(checkNote(checkedAt))}</p>` : ''),
      footerHtml: standardFooter(links),
    }),
    text:
      sorted.map((a) => `${a.title}\n${a.message}${a.url ? `\n${a.url}` : ''}`).join('\n\n') +
      (checkedAt ? `\n\n${checkNote(checkedAt)}` : '') +
      `\n\nManage alerts: ${links.manage}\nPause all emails: ${links.pause}`,
    headers: listHeaders(links),
  };
}

export function testEmail(links) {
  return alertEmail(
    [{ level: 'warning', title: 'Veynt test alert', message: "Email alerts are working. You'll get messages like this when something needs your attention." }],
    links,
  );
}

export function accountVerifyEmail(verifyUrl) {
  return {
    subject: 'Confirm your Veynt account',
    html: layout({
      heading: 'Confirm your email',
      intro: 'Welcome to Veynt. Confirm this address so we can send you alerts and help you if you forget your password. The link works for 24 hours.',
      bodyHtml: `${button(verifyUrl, 'Confirm email')}<p style="color:#6b7684;font-size:13px;margin:16px 0 0">Didn't create a Veynt account? Ignore this email and nothing happens.</p>`,
      footerHtml: 'Veynt · veynt.app',
    }),
    text: `Confirm your Veynt account: ${verifyUrl}\n\nThe link works for 24 hours. Didn't sign up? Ignore this email.`,
  };
}

export function resetPasswordEmail(resetUrl, firstPassword = false) {
  const what = firstPassword ? 'set a password for' : 'reset the password of';
  return {
    subject: firstPassword ? 'Set your Veynt password' : 'Reset your Veynt password',
    html: layout({
      heading: firstPassword ? 'Set your password' : 'Reset your password',
      intro: `Someone asked to ${what} the Veynt account for this email. The link works for 1 hour.`,
      bodyHtml: `${button(resetUrl, firstPassword ? 'Set password' : 'Choose a new password')}<p style="color:#6b7684;font-size:13px;margin:16px 0 0">Didn't ask for this? Ignore this email; your password stays the same.</p>`,
      footerHtml: 'Veynt · veynt.app',
    }),
    text: `${firstPassword ? 'Set' : 'Reset'} your Veynt password: ${resetUrl}\n\nThe link works for 1 hour. Didn't ask for this? Ignore this email.`,
  };
}
