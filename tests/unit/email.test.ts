import { describe, expect, it } from "vitest";
import { renderDeliveryEmail, renderOtpEmail } from "../../packages/email/src/index.js";

describe("packages/email", () => {
  it("escapes HTML in merchant and product strings", () => {
    const email = renderDeliveryEmail({
      brandName: "Demo <Studio>",
      orderNumber: "#1001",
      portalUrl: "https://downloads.example.com/access/abc123",
      expiresAtIso: "2026-12-20T00:00:00.000Z",
      supportEmail: "support@example.com",
      items: [
        {
          title: 'Cinema Pack <script>alert("xss")</script>',
          assetNames: ["master_18gb.zip"],
        },
      ],
    });

    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.html).toContain("Demo &lt;Studio&gt;");
    expect(email.text).toContain("master_18gb.zip");
  });

  it("renders OTP email cleanly", () => {
    const otp = renderOtpEmail({
      brandName: "Demo Studio",
      orderNumber: "#1001",
      code: "482910",
      ttlMinutes: 10,
      supportEmail: "support@example.com",
    });
    expect(otp.subject).toContain("482910");
    expect(otp.html).toContain("482910");
    expect(otp.text).toContain("10 minutes");
  });

  it("renders custom email templates with safe variable interpolation and HTML escaping", () => {
    const email = renderDeliveryEmail({
      brandName: "Demo Studio",
      orderNumber: "#2048",
      portalUrl: "https://downloads.example.com/access/tok123",
      expiresAtIso: "2026-12-20T00:00:00.000Z",
      supportEmail: "support@example.com",
      items: [{ title: "Master Pack", assetNames: ["pack.zip"] }],
      customTemplate: {
        subject: "[{{shop_name}}] Ready: {{order_number}}",
        heading: "Download ready <img src=x onerror=alert(1)>",
        bodyText: "Hi! Order {{order_number}} is ready.\nSupport: {{support_email}}",
        buttonText: "Get Files Now",
      },
    });

    expect(email.subject).toBe("[Demo Studio] Ready: #2048");
    expect(email.html).not.toContain("<img");
    expect(email.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(email.html).toContain("Order #2048 is ready.<br>Support: support@example.com");
    expect(email.html).toContain("Get Files Now");
    expect(email.text).toContain("Order #2048 is ready.");
  });
});
