import test from "node:test";
import assert from "node:assert/strict";
import { getSharedAbaQrConfig } from "../../src/config/platform-payment.js";
import { getSharedAbaQr } from "../../src/modules/payments/payment.controller.js";
import paymentRoutes from "../../src/modules/payments/payment.routes.js";

function withConfig(t, imageUrl, accountName) {
    const oldUrl = process.env.PLATFORM_ABA_QR_IMAGE_URL;
    const oldName = process.env.PLATFORM_ABA_ACCOUNT_NAME;
    t.after(() => {
        if (oldUrl === undefined) delete process.env.PLATFORM_ABA_QR_IMAGE_URL;
        else process.env.PLATFORM_ABA_QR_IMAGE_URL = oldUrl;
        if (oldName === undefined) delete process.env.PLATFORM_ABA_ACCOUNT_NAME;
        else process.env.PLATFORM_ABA_ACCOUNT_NAME = oldName;
    });
    if (imageUrl === undefined) delete process.env.PLATFORM_ABA_QR_IMAGE_URL;
    else process.env.PLATFORM_ABA_QR_IMAGE_URL = imageUrl;
    if (accountName === undefined) delete process.env.PLATFORM_ABA_ACCOUNT_NAME;
    else process.env.PLATFORM_ABA_ACCOUNT_NAME = accountName;
}

test("shared ABA QR is available only when both platform configuration values are valid", (t) => {
    withConfig(t, undefined, undefined);
    assert.equal(getSharedAbaQrConfig(), null);
    process.env.PLATFORM_ABA_QR_IMAGE_URL = "https://cdn.example.test/shared-qr.png";
    assert.equal(getSharedAbaQrConfig(), null);
    process.env.PLATFORM_ABA_ACCOUNT_NAME = "Platform Account";
    assert.deepEqual(getSharedAbaQrConfig(), {
        image_url: "https://cdn.example.test/shared-qr.png",
        account_name: "Platform Account"
    });
    process.env.PLATFORM_ABA_QR_IMAGE_URL = "javascript:alert(1)";
    assert.equal(getSharedAbaQrConfig(), null);
});

test("shared ABA QR retrieval is public and has no public write route", () => {
    const route = paymentRoutes.stack.find((layer) => layer.route?.path === "/aba-qr");
    assert.ok(route);
    assert.equal(route.route.methods.get, true);
    assert.equal(route.route.stack.length, 1);
    assert.equal(route.route.stack[0].handle, getSharedAbaQr);
    assert.equal(paymentRoutes.stack.some((layer) => layer.route?.path === "/aba-qr" && (layer.route.methods.post || layer.route.methods.patch || layer.route.methods.put || layer.route.methods.delete)), false);
});

test("public shared ABA QR response contains only platform configuration", (t) => {
    withConfig(t, "/assets/shared-qr.png", "Platform Account");
    const res = { json(body) { this.body = body; return this; } };
    getSharedAbaQr({}, res);
    assert.deepEqual(res.body, {
        success: true,
        aba_qr: { image_url: "/assets/shared-qr.png", account_name: "Platform Account" }
    });
});
