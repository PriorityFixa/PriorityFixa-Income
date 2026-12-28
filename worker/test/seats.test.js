/* Runs the Worker on Cloudflare's local runtime with a pretend M-Pesa. Nothing live is touched.
   npm install && npm test */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Miniflare, Response as MfResponse } from "miniflare";

const VIP = "evt-leadership-summit-2027:vip";   // 30 seats, 22 already sold: 8 left
const source = readFileSync(new URL("../index.js", import.meta.url), "utf8");

async function start({ guard = true, code = source } = {}) {
    let n = 0;
    const s = { emails: [], refusePrompt: false };
    s.mf = new Miniflare({
        modules: true, script: code, compatibilityDate: "2026-08-01", kvNamespaces: ["ORDERS_KV"],
        ...(guard ? { durableObjects: { SEAT_GUARD: { className: "SeatGuard", useSQLite: true } } } : {}),
        bindings: { MPESA_CONSUMER_KEY: "a", MPESA_CONSUMER_SECRET: "b", MPESA_SHORTCODE: "1", MPESA_PASSKEY: "p",
            CALLBACK_SECRET: "s", ADMIN_TOKEN: "t", BREVO_API_KEY: "k", TICKET_FROM_EMAIL: "a@b.co", RESEND_API_KEY: "r", OWNER_EMAIL: "o@b.co" },
        outboundService: async (req) => {
            const ok = (o) => new MfResponse(JSON.stringify(o));
            if (req.url.includes("oauth")) return ok({ access_token: "x" });
            if (req.url.includes("processrequest")) return s.refusePrompt ? ok({ ResponseCode: "1" })
                : ok({ ResponseCode: "0", CheckoutRequestID: "C" + (++n), MerchantRequestID: "M" + n });
            if (req.url.includes("stkpushquery")) return ok({ ResultCode: "0", ResultDesc: "ok" });
            s.emails.push(JSON.parse(await req.text()).subject);
            return ok({ id: 1 });
        }
    });
    s.kv = await s.mf.getKVNamespace("ORDERS_KV");
    s.call = async (path, body, i = 0) => {
        const r = await s.mf.dispatchFetch("https://x.test" + path, { method: body ? "POST" : "GET",
            headers: { "CF-Connecting-IP": "10.0.0." + i, Authorization: "Bearer t" }, body: body && JSON.stringify(body) });
        return { status: r.status, ...(await r.json()) };
    };
    s.order = (i, quantity = 1) => s.call("/orders", { customer: { name: "B" + i, phone: "", email: `b${i}@t.co` }, items: [{ id: VIP, quantity }] }, i);
    s.pay = (o, i) => s.call("/payments/mpesa", { orderId: o.orderId, amount: o.order.total, phone: "2547000000" + (10 + i) }, i);
    s.answer = (p, i, code = 0) => s.call("/mpesa/callback?key=s", { Body: { stkCallback: { ResultCode: code, ResultDesc: "r",
        CheckoutRequestID: p.mpesa.CheckoutRequestID, CallbackMetadata: { Item: [{ Name: "Amount", Value: p.payment.amount }, { Name: "MpesaReceiptNumber", Value: "R" + i }] } } } }, i);
    s.vip = async () => (await s.call("/catalogue")).items.find(x => x.id === VIP);
    return s;
}
const people = (n) => [...Array(n).keys()];
const tickets = (s) => s.emails.filter(x => x.startsWith("Your ticket")).length;

test("12 people rush for 8 seats: 8 pay and get tickets, 4 are refused before paying", async () => {
    const s = await start();
    try {
        const orders = await Promise.all(people(12).map(i => s.order(i)));
        const prompts = await Promise.all(orders.map((o, i) => s.pay(o, i)));
        const ok = prompts.filter(p => p.status === 200), no = prompts.filter(p => p.status === 409);
        assert.equal(ok.length, 8);
        assert.equal(no.length, 4);
        assert.ok(no.every(p => p.code === "SOLD_OUT"));
        assert.equal((await s.vip()).left, 0);
        await Promise.all(ok.map((p, i) => s.answer(p, i)));
        assert.equal(tickets(s), 8);
        const sum = await s.call("/admin/summary");
        assert.equal(sum.counts.paid, 8);
        assert.equal(sum.tickets.find(t => t.id === VIP).sold, 30);
    } finally { await s.mf.dispose(); }
});

test("a cancelled or refused prompt gives the seats back", async () => {
    const s = await start();
    try {
        const p = await s.pay(await s.order(1, 8), 1);
        assert.equal((await s.vip()).left, 0);
        await s.answer(p, 1, 1032);
        assert.equal((await s.vip()).left, 8);
        s.refusePrompt = true;
        assert.equal((await s.pay(await s.order(2, 8), 2)).status, 502);
        assert.equal((await s.vip()).left, 8);
    } finally { await s.mf.dispose(); }
});

test("the same payment reported twice is counted once", async () => {
    const s = await start();
    try {
        const p = await s.pay(await s.order(1, 2), 1);
        await Promise.all([s.answer(p, 1), s.answer(p, 1)]);
        await s.answer(p, 1);
        assert.equal((await s.vip()).left, 6);
        assert.equal(tickets(s), 1);
    } finally { await s.mf.dispose(); }
});

test("seats sold before this version still count", async () => {
    const s = await start();
    try {
        await s.kv.put("SEATS_SOLD:" + VIP, "5");
        assert.equal((await s.vip()).left, 3);
        const p = await s.pay(await s.order(1, 3), 1);
        await s.answer(p, 1);
        assert.equal((await s.vip()).left, 0);
        assert.equal(await s.kv.get("SEATS_SOLD:" + VIP), "8");
        assert.equal((await s.order(2)).status, 409);
    } finally { await s.mf.dispose(); }
});

test("paid after the hold ran out: the ticket is still sent and the owner is told", async () => {
    const s = await start({ code: source.replace("const HOLD_MS = 10 * 60000", "const HOLD_MS = 1") });
    try {
        const orders = [await s.order(1, 8), await s.order(2, 8)];
        const prompts = [await s.pay(orders[0], 1), await s.pay(orders[1], 2)];
        for (const i of [0, 1]) await s.answer(prompts[i], i);
        assert.equal(tickets(s), 2);
        assert.equal(s.emails.filter(x => x.startsWith("Oversold")).length, 1);
    } finally { await s.mf.dispose(); }
});

test("without the SEAT_GUARD binding, selling still works the old way", async () => {
    const s = await start({ guard: false });
    try {
        await s.answer(await s.pay(await s.order(1, 2), 1), 1);
        assert.equal((await s.vip()).left, 6);
        assert.equal(tickets(s), 1);
    } finally { await s.mf.dispose(); }
});
