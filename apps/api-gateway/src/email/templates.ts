// ── Shared layout shell ─────────────────────────────────────────────

function emailShell(content: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>Wheelers</title>
</head>
<body style="margin:0;padding:0;background-color:#FFFAF5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#FFFAF5;">
<tr><td align="center" style="padding:40px 20px;">
<table role="presentation" width="100%" style="max-width:520px;background-color:#FFFFFF;border:2.5px solid #0D0D0D;border-radius:10px;overflow:hidden;">

<!-- Header -->
<tr>
<td style="background-color:#FF5C00;padding:32px 36px;text-align:center;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
  <tr><td align="center">
    <div style="width:52px;height:52px;border-radius:50%;background-color:rgba(255,255,255,0.2);display:inline-block;line-height:52px;text-align:center;">
      <span style="font-size:22px;font-weight:800;color:#FFFFFF;letter-spacing:-0.5px;">W</span>
    </div>
  </td></tr>
  <tr><td align="center" style="padding-top:12px;">
    <span style="font-size:18px;font-weight:800;color:#FFFFFF;letter-spacing:-0.3px;">WHEELERS</span>
  </td></tr>
  </table>
</td>
</tr>

<!-- Body -->
<tr>
<td style="padding:36px 36px 28px;">
${content}
</td>
</tr>

<!-- Footer -->
<tr>
<td style="padding:0 36px 32px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
  <tr><td style="border-top:1.5px solid #E8DDD3;padding-top:20px;">
    <p style="margin:0;font-size:11px;color:#786F68;line-height:18px;text-align:center;">
      Need help? Reach us at <a href="mailto:support@wheelersng.com" style="color:#FF5C00;text-decoration:none;font-weight:600;">support@wheelersng.com</a>
    </p>
    <p style="margin:8px 0 0;font-size:10px;color:#B5ACA4;line-height:15px;text-align:center;">
      Wheelers &middot; ride. earn. own.
    </p>
  </td></tr>
  </table>
</td>
</tr>

</table>
</td></tr>
</table>
</body>
</html>`;
}

// ── Welcome email for new drivers ───────────────────────────────────

export function buildWelcomeDriverEmail(driverName?: string): { subject: string; html: string; from: string } {
  const greeting = driverName ? `Hi ${driverName},` : 'Hi there,';

  const html = emailShell(`
  <h1 style="margin:0 0 16px;font-size:22px;font-weight:800;color:#0D0D0D;line-height:28px;letter-spacing:-0.3px;">
    Welcome to Wheelers!
  </h1>
  <p style="margin:0 0 16px;font-size:14px;color:#0D0D0D;line-height:22px;">
    ${greeting}
  </p>
  <p style="margin:0 0 16px;font-size:14px;color:#0D0D0D;line-height:22px;">
    You're now part of the Wheelers driver community. We're building something different &mdash; a ride-hailing platform where drivers actually own a piece of the network.
  </p>
  <p style="margin:0 0 16px;font-size:14px;color:#0D0D0D;line-height:22px;">
    Here's what to do next:
  </p>
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;">
    <tr>
      <td style="padding:0 12px 12px 0;vertical-align:top;">
        <div style="width:28px;height:28px;border-radius:50%;background-color:#FFF0E8;border:2px solid #FF5C00;text-align:center;line-height:28px;font-size:12px;font-weight:700;color:#FF5C00;">1</div>
      </td>
      <td style="padding:0 0 12px;font-size:14px;color:#0D0D0D;line-height:20px;">
        <strong>Complete your profile</strong> &mdash; upload your documents so we can verify your account.
      </td>
    </tr>
    <tr>
      <td style="padding:0 12px 12px 0;vertical-align:top;">
        <div style="width:28px;height:28px;border-radius:50%;background-color:#FFF0E8;border:2px solid #FF5C00;text-align:center;line-height:28px;font-size:12px;font-weight:700;color:#FF5C00;">2</div>
      </td>
      <td style="padding:0 0 12px;font-size:14px;color:#0D0D0D;line-height:20px;">
        <strong>Get approved</strong> &mdash; we'll review your documents and get you on the road.
      </td>
    </tr>
    <tr>
      <td style="padding:0 12px 0 0;vertical-align:top;">
        <div style="width:28px;height:28px;border-radius:50%;background-color:#FFF0E8;border:2px solid #FF5C00;text-align:center;line-height:28px;font-size:12px;font-weight:700;color:#FF5C00;">3</div>
      </td>
      <td style="padding:0;font-size:14px;color:#0D0D0D;line-height:20px;">
        <strong>Start earning</strong> &mdash; accept rides, set your own schedule, and build your reputation.
      </td>
    </tr>
  </table>
  <p style="margin:0;font-size:14px;color:#0D0D0D;line-height:22px;">
    We're glad to have you on board. Let's ride.
  </p>
  <p style="margin:16px 0 0;font-size:14px;color:#786F68;line-height:22px;">
    &mdash; The Wheelers Team
  </p>`);

  return {
    subject: 'Welcome to Wheelers — let\'s get you on the road',
    html,
    from: 'Wheelers <hello@wheelersng.com>',
  };
}

// ── Driver KYC approved ─────────────────────────────────────────────

export function buildDriverApprovedEmail(driverName?: string): { subject: string; html: string; from: string } {
  const greeting = driverName ? `Hi ${driverName},` : 'Hi there,';

  const html = emailShell(`
  <h1 style="margin:0 0 16px;font-size:22px;font-weight:800;color:#0D0D0D;line-height:28px;letter-spacing:-0.3px;">
    You're approved &mdash; welcome aboard!
  </h1>
  <p style="margin:0 0 16px;font-size:14px;color:#0D0D0D;line-height:22px;">
    ${greeting}
  </p>
  <p style="margin:0 0 20px;font-size:14px;color:#0D0D0D;line-height:22px;">
    Your documents have been reviewed and your driver account is now <strong>approved</strong>. You can go online and start accepting rides right away.
  </p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
    <tr><td align="center">
      <div style="display:inline-block;background-color:#FFF0E8;border:2.5px solid #0D0D0D;border-radius:10px;padding:14px 32px;font-size:15px;font-weight:800;color:#FF5C00;letter-spacing:0.5px;">
        ACCOUNT APPROVED
      </div>
    </td></tr>
  </table>
  <p style="margin:0 0 16px;font-size:14px;color:#0D0D0D;line-height:22px;">
    To start earning:
  </p>
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;">
    <tr>
      <td style="padding:0 12px 12px 0;vertical-align:top;">
        <div style="width:28px;height:28px;border-radius:50%;background-color:#FFF0E8;border:2px solid #FF5C00;text-align:center;line-height:28px;font-size:12px;font-weight:700;color:#FF5C00;">1</div>
      </td>
      <td style="padding:0 0 12px;font-size:14px;color:#0D0D0D;line-height:20px;">
        <strong>Open the Wheelers driver app</strong> &mdash; your account is ready to go.
      </td>
    </tr>
    <tr>
      <td style="padding:0 12px 12px 0;vertical-align:top;">
        <div style="width:28px;height:28px;border-radius:50%;background-color:#FFF0E8;border:2px solid #FF5C00;text-align:center;line-height:28px;font-size:12px;font-weight:700;color:#FF5C00;">2</div>
      </td>
      <td style="padding:0 0 12px;font-size:14px;color:#0D0D0D;line-height:20px;">
        <strong>Go online</strong> &mdash; you'll start seeing ride requests from riders near you.
      </td>
    </tr>
    <tr>
      <td style="padding:0 12px 0 0;vertical-align:top;">
        <div style="width:28px;height:28px;border-radius:50%;background-color:#FFF0E8;border:2px solid #FF5C00;text-align:center;line-height:28px;font-size:12px;font-weight:700;color:#FF5C00;">3</div>
      </td>
      <td style="padding:0;font-size:14px;color:#0D0D0D;line-height:20px;">
        <strong>Bid and earn</strong> &mdash; your earnings land in your Wheelers wallet after each ride.
      </td>
    </tr>
  </table>
  <p style="margin:0;font-size:14px;color:#0D0D0D;line-height:22px;">
    Drive safe out there.
  </p>
  <p style="margin:16px 0 0;font-size:14px;color:#786F68;line-height:22px;">
    &mdash; The Wheelers Team
  </p>`);

  return {
    subject: 'You\'re approved — start driving with Wheelers',
    html,
    from: 'Wheelers <hello@wheelersng.com>',
  };
}

// ── Driver verification needs a fix ──────────────────────────────────

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Sent when an admin sends items back: what to fix, in the admin's words. */
export function buildDriverRejectedEmail(
  driverName: string | undefined,
  items: { label: string; reason?: string }[],
): { subject: string; html: string; from: string } {
  const greeting = driverName ? `Hi ${escapeHtml(driverName)},` : 'Hi there,';
  const rows = items.map((item) => `
    <tr><td style="padding:0 0 12px;font-size:14px;color:#0D0D0D;line-height:20px;">
      <strong>${escapeHtml(item.label)}</strong>${item.reason ? ` &mdash; ${escapeHtml(item.reason)}` : ''}
    </td></tr>`).join('');

  const html = emailShell(`
  <h1 style="margin:0 0 16px;font-size:22px;font-weight:800;color:#0D0D0D;line-height:28px;letter-spacing:-0.3px;">
    ${items.length === 1 ? 'One thing to fix' : 'A few things to fix'}
  </h1>
  <p style="margin:0 0 16px;font-size:14px;color:#0D0D0D;line-height:22px;">
    ${greeting}
  </p>
  <p style="margin:0 0 20px;font-size:14px;color:#0D0D0D;line-height:22px;">
    We checked your documents and need you to send ${items.length === 1 ? 'this' : 'these'} again. Everything else is kept, so you only redo what's listed.
  </p>
  <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;">${rows}
  </table>
  <p style="margin:0;font-size:14px;color:#0D0D0D;line-height:22px;">
    Open the Wheelers driver app to fix it. We'll look again as soon as you send it.
  </p>
  <p style="margin:16px 0 0;font-size:14px;color:#786F68;line-height:22px;">
    &mdash; The Wheelers Team
  </p>`);

  return {
    subject: 'Your Wheelers verification needs a fix',
    html,
    from: 'Wheelers <hello@wheelersng.com>',
  };
}

// ── Password reset code email ───────────────────────────────────────

export function buildPasswordResetEmail(code: string): { subject: string; html: string; from: string } {
  const html = emailShell(`
  <h1 style="margin:0 0 16px;font-size:22px;font-weight:800;color:#0D0D0D;line-height:28px;letter-spacing:-0.3px;">
    Reset your password
  </h1>
  <p style="margin:0 0 20px;font-size:14px;color:#0D0D0D;line-height:22px;">
    You requested a password reset. Use this code in the Wheelers app to set a new password:
  </p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;">
    <tr><td align="center">
      <div style="display:inline-block;background-color:#FFF0E8;border:2.5px solid #0D0D0D;border-radius:10px;padding:16px 36px;letter-spacing:8px;font-size:32px;font-weight:800;color:#FF5C00;">
        ${code}
      </div>
    </td></tr>
  </table>
  <p style="margin:0 0 8px;font-size:14px;color:#0D0D0D;line-height:22px;">
    This code expires in <strong>10 minutes</strong>.
  </p>
  <p style="margin:0;font-size:13px;color:#786F68;line-height:20px;">
    If you didn't request this, you can safely ignore this email. Your password won't change.
  </p>`);

  return {
    subject: 'Your Wheelers password reset code',
    html,
    from: 'Wheelers <noreply@wheelersng.com>',
  };
}

// ── Crypto identity check (21 Dec 2026) ─────────────────────────────

/** The black wordmark, served by wheelersng.com (PNG: Gmail and Outlook drop SVG). */
export const WHEELERS_WORDMARK_URL = 'https://wheelersng.com/wheelers-wordmark.png';
/** Opens the app when it is installed, the store when not. */
const OPEN_APP_URL = 'https://wheelersng.com/download';

/** One numbered step of "what's next". */
function verifiedStep(n: number, title: string, text: string): string {
  return `<tr>
<td width="44" valign="top" style="padding:0 0 22px;">
  <table role="presentation" cellpadding="0" cellspacing="0"><tr>
  <td width="32" height="32" align="center" valign="middle" bgcolor="#FFF1E3" style="width:32px;height:32px;border-radius:16px;background-color:#FFF1E3;font-size:14px;font-weight:800;color:#C25400;line-height:32px;">${n}</td>
  </tr></table>
</td>
<td valign="top" style="padding:0 0 22px;">
  <p style="margin:0 0 3px;font-size:16px;font-weight:700;color:#141414;line-height:22px;">${title}</p>
  <p style="margin:0;font-size:14px;color:#5F5750;line-height:21px;">${text}</p>
</td>
</tr>`;
}

/**
 * To the rider: the crypto check passed (Timi, 21 Dec 2026: our logo, a warm message, no limits in it).
 * Its own layout, not emailShell: the wordmark on white, an orange band with the tick, then two steps.
 * Tables and inline styles only, so Gmail, Outlook and Apple Mail draw it the same.
 */
export function buildCryptoVerifiedEmail(name?: string | null): { subject: string; html: string; from: string } {
  const first = (name ?? '').trim().split(/\s+/)[0] ?? '';
  const who = first ? `, ${escapeHtml(first)}` : '';
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<meta name="color-scheme" content="light only"/>
<meta name="supported-color-schemes" content="light"/>
<title>You're verified</title>
</head>
<body style="margin:0;padding:0;background-color:#FFF8EF;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#FFF8EF;">Crypto on Wheelers is open to you. Create your wallet next.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#FFF8EF" style="background-color:#FFF8EF;">
<tr><td align="center" style="padding:32px 16px 40px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">

<tr><td align="left" style="padding:0 4px 20px;">
  <img src="${WHEELERS_WORDMARK_URL}" width="132" height="28" alt="Wheelers" style="display:block;width:132px;height:28px;border:0;outline:none;text-decoration:none;"/>
</td></tr>

<tr><td bgcolor="#FFFFFF" style="background-color:#FFFFFF;border-radius:24px;overflow:hidden;border:1px solid #F0E4D6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">

<tr><td bgcolor="#FF7700" style="background-color:#FF7700;padding:36px 32px 32px;border-radius:24px 24px 0 0;">
  <table role="presentation" cellpadding="0" cellspacing="0"><tr>
  <td width="56" height="56" align="center" valign="middle" bgcolor="#FFFFFF" style="width:56px;height:56px;border-radius:28px;background-color:#FFFFFF;font-size:28px;font-weight:800;color:#FF7700;line-height:56px;">&#10003;</td>
  </tr></table>
  <h1 style="margin:22px 0 8px;font-size:30px;font-weight:800;color:#FFFFFF;line-height:34px;letter-spacing:-0.6px;">You're verified${who}</h1>
  <p style="margin:0;font-size:16px;color:#FFF3E6;line-height:24px;">Your identity check passed. Crypto on Wheelers is open to you.</p>
</td></tr>

<tr><td style="padding:30px 32px 8px;">
  <p style="margin:0 0 20px;font-size:13px;font-weight:700;color:#8A8078;line-height:18px;">What's next</p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
  ${verifiedStep(1, 'Create your wallet', 'In the app, open Wallet. Only you hold its keys.')}
  ${verifiedStep(2, 'Add money', 'By bank transfer in naira, or from another crypto wallet.')}
  </table>
</td></tr>

<tr><td style="padding:4px 32px 30px;">
  <table role="presentation" cellpadding="0" cellspacing="0"><tr>
  <td bgcolor="#141414" style="background-color:#141414;border-radius:14px;">
    <a href="${OPEN_APP_URL}" style="display:inline-block;padding:15px 28px;font-size:15px;font-weight:700;color:#FFFFFF;text-decoration:none;line-height:20px;">Open Wheelers</a>
  </td>
  </tr></table>
</td></tr>

<tr><td style="padding:0 32px 30px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
  <td bgcolor="#F7F3EE" style="background-color:#F7F3EE;border-radius:14px;padding:14px 16px;font-size:13px;color:#5F5750;line-height:19px;">
    <strong style="color:#141414;">Keep your secret words to yourself.</strong> Wheelers will never ask for them.
  </td>
  </tr></table>
</td></tr>

</table>
</td></tr>

<tr><td align="center" style="padding:24px 16px 0;">
  <p style="margin:0;font-size:12px;color:#8A8078;line-height:18px;">Questions? <a href="mailto:support@wheelersng.com" style="color:#C25400;text-decoration:none;font-weight:600;">support@wheelersng.com</a></p>
  <p style="margin:6px 0 0;font-size:12px;color:#B5ACA4;line-height:18px;">Wheelers &middot; Lagos</p>
</td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;
  return { subject: "You're verified for crypto on Wheelers", html, from: 'Wheelers <hello@wheelersng.com>' };
}

/**
 * To the reviewers (Timi and Ike, D5): a crypto check needs a person. No approve or reject link on purpose: mail
 * scanners open every link, and emails get forwarded. The decision is made in admin, behind the login.
 */
export function buildCryptoKycReviewEmail(input: { who: string; phone: string | null; why: string; adminUrl: string; second?: boolean }): { subject: string; html: string; from: string } {
  const html = emailShell(`
  <h1 style="margin:0 0 16px;font-size:20px;font-weight:800;color:#0D0D0D;line-height:26px;">${input.second ? 'Still waiting: ' : ''}a crypto check needs a review</h1>
  <p style="margin:0 0 8px;font-size:14px;color:#0D0D0D;line-height:22px;"><strong>${escapeHtml(input.who)}</strong>${input.phone ? ` &middot; ${escapeHtml(input.phone)}` : ''}</p>
  <p style="margin:0 0 20px;font-size:14px;color:#0D0D0D;line-height:22px;">${escapeHtml(input.why)}</p>
  <p style="margin:0;font-size:14px;line-height:22px;"><a href="${escapeHtml(input.adminUrl)}" style="color:#B04A00;font-weight:700;">Open in admin</a></p>`);
  return {
    subject: `[Wheelers crypto check] ${input.second ? 'Still waiting: ' : ''}${input.who}`,
    html,
    from: 'Wheelers <noreply@wheelersng.com>',
  };
}
