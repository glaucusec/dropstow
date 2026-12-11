export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface DeliveryEmailInput {
  brandName: string;
  orderNumber: string;
  portalUrl: string;
  expiresAtIso: string;
  supportEmail: string;
  items: Array<{
    title: string;
    assetNames: string[];
  }>;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function renderDeliveryEmail(input: DeliveryEmailInput): RenderedEmail {
  const safeBrand = escapeHtml(input.brandName);
  const safeOrder = escapeHtml(input.orderNumber);
  const safeUrl = escapeHtml(input.portalUrl);
  const safeSupport = escapeHtml(input.supportEmail);
  const expiresFormatted = new Date(input.expiresAtIso).toUTCString();

  const itemsHtml = input.items
    .map((item) => {
      const assetsList =
        item.assetNames.length > 0
          ? `<ul style="margin:6px 0 0;padding-left:18px;color:#475569;font-size:13px;">${item.assetNames
              .map((a) => `<li>${escapeHtml(a)}</li>`)
              .join("")}</ul>`
          : "";
      return `<li style="margin-bottom:10px;"><strong style="color:#0f172a;">${escapeHtml(
        item.title
      )}</strong>${assetsList}</li>`;
    })
    .join("");

  const itemsText = input.items
    .map((item) => {
      const assets = item.assetNames.map((a) => `  - ${a}`).join("\n");
      return `* ${item.title}${assets ? "\n" + assets : ""}`;
    })
    .join("\n");

  const subject = `Your ${input.brandName} digital download (${input.orderNumber})`;

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:32px;">
          <tr>
            <td>
              <p style="margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#64748b;">${safeBrand}</p>
              <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#0f172a;">Your digital files are ready</h1>
              <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#334155;">
                Thank you for order <strong>${safeOrder}</strong>. Use the secure download portal below to verify your email and access your files.
              </p>
              <div style="margin:0 0 24px;padding:16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;">
                <p style="margin:0 0 10px;font-size:13px;font-weight:600;color:#0f172a;">Included items</p>
                <ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.5;">
                  ${itemsHtml}
                </ul>
              </div>
              <p style="margin:0 0 24px;">
                <a href="${safeUrl}" style="display:inline-block;padding:12px 22px;background:#0f172a;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;border-radius:8px;">
                  Open Download Portal
                </a>
              </p>
              <p style="margin:0 0 12px;font-size:13px;line-height:1.5;color:#475569;">
                Access expires on <strong>${escapeHtml(expiresFormatted)}</strong>. For large archives, we recommend a reliable connection or a download manager that supports HTTP Range resume.
              </p>
              <p style="margin:0;font-size:13px;line-height:1.5;color:#64748b;">
                If the button does not work, copy this link into your browser:<br>
                <span style="word-break:break-all;color:#334155;">${safeUrl}</span>
              </p>
              <hr style="margin:24px 0;border:none;border-top:1px solid #e2e8f0;">
              <p style="margin:0;font-size:12px;color:#64748b;">
                Need help with your download? Reply to <a href="mailto:${safeSupport}" style="color:#0f172a;">${safeSupport}</a>.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = `${input.brandName} — Your digital files are ready

Order: ${input.orderNumber}

Included items:
${itemsText}

Open your download portal:
${input.portalUrl}

Access expires on: ${expiresFormatted}

Need help? Contact ${input.supportEmail}`;

  return { subject, html, text };
}

export interface OtpEmailInput {
  brandName: string;
  orderNumber: string;
  code: string;
  ttlMinutes: number;
  supportEmail: string;
}

export function renderOtpEmail(input: OtpEmailInput): RenderedEmail {
  const safeBrand = escapeHtml(input.brandName);
  const safeOrder = escapeHtml(input.orderNumber);
  const safeCode = escapeHtml(input.code);
  const safeSupport = escapeHtml(input.supportEmail);

  const subject = `${input.code} is your ${input.brandName} verification code`;

  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:480px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:32px;">
          <tr>
            <td>
              <p style="margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#64748b;">${safeBrand}</p>
              <h1 style="margin:0 0 12px;font-size:20px;color:#0f172a;">Verification code</h1>
              <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#334155;">
                Enter this code to verify your email for order <strong>${safeOrder}</strong>:
              </p>
              <div style="margin:0 0 20px;padding:16px;background:#f1f5f9;border-radius:8px;text-align:center;font-size:28px;font-weight:700;letter-spacing:0.25em;color:#0f172a;font-family:monospace;">
                ${safeCode}
              </div>
              <p style="margin:0 0 12px;font-size:13px;color:#475569;">
                This code expires in ${input.ttlMinutes} minutes. If you did not request it, you can ignore this email.
              </p>
              <p style="margin:0;font-size:12px;color:#64748b;">
                Support: ${safeSupport}
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = `${input.brandName} verification code: ${input.code}

Order: ${input.orderNumber}
This code expires in ${input.ttlMinutes} minutes.
If you did not request it, you can ignore this email.
Support: ${input.supportEmail}`;

  return { subject, html, text };
}
