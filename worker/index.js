/* PriorityFixa Commerce API (Cloudflare Worker)
   Changes from the earlier version:
   - Prices and seats are decided here, never taken from the browser.
   - /orders/status?orderId=... now works (the checkout page uses it); /payments/status/:id still works.
   - GET /orders (the full list) needs an admin token.
   - Live or sandbox M-Pesa is one setting (MPESA_BASE_URL).
   - A paid order cannot be paid twice. Callback amounts are checked.
   - CORS can be limited to your own sites (ALLOWED_ORIGIN).

   Settings (Workers > Settings > Variables and Secrets):
     existing: MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY,
               MPESA_CALLBACK_URL (optional), RESEND_API_KEY, OWNER_EMAIL, ORDERS_KV (KV binding)
     new:      ADMIN_TOKEN       secret, any long random text; needed to list orders
               MPESA_BASE_URL    "https://sandbox.safaricom.co.ke" (default) or "https://api.safaricom.co.ke"
               ALLOWED_ORIGIN    e.g. "https://yoursite.co.ke" (default "*" = any site)
               CALLBACK_SECRET   optional secret; if set, the callback address must end in ?key=<secret>
     tickets:  BREVO_API_KEY     secret from brevo.com (SMTP & API > API keys); sends tickets to buyers
               TICKET_FROM_EMAIL the sender address you verified in Brevo, e.g. yourname@gmail.com
               TICKET_FROM_NAME  optional, the name buyers see, e.g. "PriorityFixa Events"
               RECEIPT_FROM_NAME optional, the name on fees and giving receipts (default: same as above)
   Fees and giving: if the payer gives an email, they get a receipt by email after paying (same Brevo setup).
   Safety and audit:
   - Only one M-Pesa prompt per phone at a time (60 seconds), so a double press can't charge twice.
   - If a customer still pays twice, the extra payment is recorded and the owner is emailed to refund it.
   - A paid order is processed once: tickets, seats, fee balances and emails happen a single time.
   - Every step is written to an activity log (LOG:...), including the raw M-Pesa messages.
     The owner sees it in the dashboard's Activity tab and can download it as CSV.
   - Strongly recommended: set CALLBACK_SECRET so only Safaricom's calls are accepted.
   Delivery fees (2026-12-22): DELIVERY_AREAS below sets a fee per area. GET /catalogue lists the areas
   (deliveryAreas); POST /orders with customer.receive "delivery" and deliveryArea "<id>" adds the fee.
   Hosted checkout (2026-12-20): GET /catalogue now also sends each item's name, so the hosted
   page at pay.priorityfixa.com/<client> can list it. Add https://pay.priorityfixa.com to ALLOWED_ORIGIN.
   Payment stuck fix (2026-12-20): status checks to Safaricom limited to one per order every 10 s.
   Security fixes (2026-12-13):
   - A "payment done" message is only believed after the Worker asks Safaricom itself to confirm it,
     so a faked message can't mark an order paid. If Safaricom can't confirm yet, the order stays
     pending and the checkout page's status check records it once Safaricom confirms.
   - Student lookups need the admission number AND the student's first name (any one of their names).
   - Visitors no longer see technical error details; they are kept in the activity log instead.
   M-Pesa not responding (2026-12-24): if Safaricom sends back a web page instead of data, the customer
   sees a clear message, and Safaricom's reply is kept in the activity log ("prompt_unclear"). Sign-in
   and status checks are tried a second time. The payment prompt never is, so nobody is asked twice.
   Seats (2026-12-29): the SeatGuard below counts seats one buyer at a time, so an event can't be oversold.
   Seats are held for HOLD_MS when the M-Pesa prompt is requested, kept when it is paid, and freed when it
   fails. Needs the SEAT_GUARD binding in wrangler.toml; without it seats are counted the old way.
   Attempt limits (per device/IP, per minute; edit LIMITS below):
   - 5 wrong admin codes, then the dashboard is locked for that device for the rest of the minute.
   - 20 student lookups or fee orders.
   - 5 M-Pesa payment prompts.
   Over the limit, the visitor gets "Too many attempts. Wait a minute and try again." (HTTP 429).
   Event tickets: when an order with event tickets is paid, the buyer gets a ticket number and a
   ticket page (GET /ticket/<code>) with a QR code, emailed to them. The owner checks people in
   from the dashboard (POST /admin/checkin).
   Owner events (2026-12-19): the owner adds, edits, hides and deletes events from the dashboard's
   Events tab. They are saved in KV as EVENT:<id> (title, date, venue, photo link, tickets with
   price and seats) and sold exactly like the events in CATALOGUE below. GET /catalogue sends them
   to the Events page, so a new event shows on the site without editing any file.
   Owner routes: GET /admin/events, POST /admin/events (save), POST /admin/events/delete.
*/

/* ---------- What can be sold. EDIT to match your sites. ----------
   This is the ONLY place prices are set. The pages read them from GET /catalogue, and orders
   are charged from here. Keys are the ids the pages put in the cart.
   Events use "eventId:ticketId". capacity/sold: sold is the starting count; paid orders add to it.
   Add  active: false  to stop selling an item (it disappears from the shop; a ticket shows as sold out).
   The names, photos and descriptions stay in the site files (products.js, events.js). */
const CATALOGUE = {
    // Starter: speakers, coaches and trainers
    "prod-coaching-1on1":     { name: "1:1 coaching session", price: 10 },
    "prod-leadership-course": { name: "Leadership video course", price: 10 },
    "prod-workbook-pdf":      { name: "Workbook (PDF)", price: 10 },
    "prod-book-signed":       { name: "Signed book", price: 10 },
    "prod-team-workshop":     { name: "Team workshop", price: 10 },
    "prod-keynote-deposit":   { name: "Keynote booking deposit", price: 10 },

    // Stall: food, snacks and shoes
    "stall-pizza": { name: "Pizza", price: 800 },
    "stall-burger": { name: "Burger", price: 450 },
    "stall-oreo": { name: "Oreo", price: 80 },
    "stall-snicker": { name: "Snicker", price: 100 },
    "stall-skittles": { name: "Skittles", price: 20 },
    "stall-wings": { name: "Chicken wings", price: 500 },
    "stall-pizza-pie": { name: "Pizza pie", price: 350 },
    "stall-crushers": { name: "Crushers", price: 50 },

    // Grow: events
    "evt-leadership-summit-2027:early":    { name: "Leadership Summit - Early bird", price: 1000,  capacity: 50,  sold: 50 },
    "evt-leadership-summit-2027:standard": { name: "Leadership Summit - Standard",   price: 1500,  capacity: 200, sold: 143 },
    "evt-leadership-summit-2027:vip":      { name: "Leadership Summit - VIP",        price: 3500,  capacity: 30,  sold: 22 },
    "evt-team-retreat-2027:single":        { name: "Team Retreat - Single seat",     price: 4500, capacity: 40,  sold: 31 },
    "evt-team-retreat-2027:team":          { name: "Team Retreat - Team of five",    price: 20000, capacity: 8,   sold: 3 }
};

/* ---------- Delivery areas and fees. EDIT to match your deliveries. ----------
   SAMPLE VALUES: replace them with your real areas and fees before going live.
   Pages that let customers pick an area (pay.priorityfixa.com) add the area's fee to the M-Pesa total,
   as a line "Delivery - <area>". The fee is set only here, so a link or page can't change it.
   Orders that say "delivery" without an area (the Stall page) are charged no fee; you confirm the cost
   with the customer, as that page says. Leave the list empty  {}  to switch area fees off. */
const DELIVERY_AREAS = {
    "kilimani":   { name: "Kilimani (sample)",   fee: 150 },
    "westlands":  { name: "Westlands (sample)",  fee: 200 },
    "cbd":        { name: "Nairobi CBD (sample)", fee: 100 }
};

/* ---------- Schools & churches ----------
   Students live in KV as STUDENT:<ADM>. Until you upload your own list (POST /admin/students),
   these three sample students are used. paidBefore = fees already paid before this system. */
const TERM = "Term 1, 2027";
const FUNDS = ["Tithe", "Offering", "Building fund", "Missions"];
const SAMPLE_STUDENTS = {
    "ADM-1001": { name: "Wanjiku Kamau", grade: "Grade 5", fee: 28000, paidBefore: 15000 },
    "ADM-1002": { name: "Brian Otieno",  grade: "Grade 3", fee: 24000, paidBefore: 24000 },
    "ADM-1003": { name: "Faith Mwende",  grade: "Grade 7", fee: 32000, paidBefore: 10000 }
};

const MAX_QTY = 20;
const MAX_EVENTS = 100;            // owner-added events kept in KV
const HOLD_MS = 10 * 60000;        // seats are held this long while someone is paying
const PROMPT_WAIT_MS = 60000;      // one M-Pesa prompt per phone at a time
const POLL_MARK_AFTER_MS = 30000;
const CLAIM_SETTLE_MS = 1000;  // the status check records a payment only if the callback is this late
const DEFAULT_ORIGIN = "https://priorityfixa-income-api.priorityfixa.workers.dev";
const KNOWN_FAILURE_CODES = new Set([1, 1032, 1037, 1025, 2001, 1001]);
const LIMITS = { admin: 5, students: 20, prompts: 5 };   // attempts per device per minute
const TOO_MANY = "Too many attempts. Wait a minute and try again.";
const NO_STUDENT = "No student matches that admission number and first name.";

/* Counts the seats of one ticket type. Cloudflare runs one SeatGuard per ticket type and gives it one
   request at a time, so two buyers can't both take the last seat. Only storage is awaited after the
   request has been read: that is what keeps each step whole. */
export class SeatGuard {
    constructor(state) { this.storage = state.storage; }

    async fetch(request) {
        const { action, orderId, quantity, seats, soldBefore } = await request.json();
        const now = Date.now();
        let sold = await this.storage.get("sold");
        if (sold === undefined) {   // first use: start from the count kept in KV until now
            sold = Number(soldBefore) || 0;
            await this.storage.put("sold", sold);
        }
        const holds = (await this.storage.get("holds")) || {};
        for (const id of Object.keys(holds)) if (holds[id].until <= now) delete holds[id];
        const held = () => Object.values(holds).reduce((n, h) => n + h.quantity, 0);

        if (action === "hold") {
            const mine = holds[orderId];
            delete holds[orderId];
            const left = Math.max(0, seats - sold - held());
            if (quantity > left) {
                if (mine) holds[orderId] = mine;
                return Response.json({ ok: false, left });
            }
            holds[orderId] = { quantity, until: now + HOLD_MS };
            await this.storage.put("holds", holds);
            return Response.json({ ok: true });
        }
        if (action === "release") {
            delete holds[orderId];
            await this.storage.put("holds", holds);
            return Response.json({ ok: true });
        }
        if (action === "sell") {
            // The buyer has paid, so this always counts, once per order, even if the hold ran out.
            const key = "order:" + orderId;
            if (!(await this.storage.get(key))) {
                sold += quantity;
                delete holds[orderId];
                await this.storage.put({ [key]: quantity, sold, holds });
            }
            return Response.json({ sold, over: Math.max(0, sold - seats) });
        }
        return Response.json({ sold, held: held() });
    }
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, "") || "/";
        const cors = corsFor(env, request);
        const json = (data, status = 200) => jsonResponse(data, status, cors);
        const ip = request.headers.get("CF-Connecting-IP") || "";

        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

        try {
            /* ----- Attempt limits ----- */
            const adminRoute = path.startsWith("/admin/") || path === "/reports/school" || (path === "/orders" && request.method === "GET");
            if (adminRoute) {
                if (await overLimit(env, "admin", ip, LIMITS.admin)) return json({ success: false, error: TOO_MANY }, 429);
                if (!isAdmin(request, env)) {
                    if (await countAttempt(env, "admin", ip) === LIMITS.admin) {
                        await logEvent(env, "", "rate_limited", "unknown " + ip, `${LIMITS.admin} wrong admin codes: locked for this minute`);
                    }
                    return json({ success: false, error: "Not allowed." }, 401);
                }
            }
            const limited = (path === "/fees/student" || path === "/fees/orders") ? ["students", LIMITS.students]
                : path === "/payments/mpesa" ? ["prompts", LIMITS.prompts] : null;
            if (limited) {
                if (await overLimit(env, limited[0], ip, limited[1])) return json({ success: false, error: TOO_MANY }, 429);
                await countAttempt(env, limited[0], ip);
            }

            if (path === "/" && request.method === "GET") {
                return json({ success: true, service: "PriorityFixa Commerce API", status: "online" });
            }

            /* ----- Public price list: the pages read this ----- */
            if (path === "/catalogue" && request.method === "GET") {
                const items = [];
                const owner = await ownerEvents(env);
                for (const [id, e] of Object.entries(await fullCatalogue(env, owner))) {
                    const item = { id, name: e.name, price: e.price, active: e.active !== false };
                    if (e.capacity !== undefined) {
                        const left = await seatsLeft(env, id, e);
                        item.capacity = e.capacity;
                        item.sold = e.capacity - left;
                        item.left = left;
                    }
                    items.push(item);
                }
                const events = owner.filter(ev => ev.active !== false).map(publicEvent);
                const deliveryAreas = Object.entries(DELIVERY_AREAS).map(([id, a]) => ({ id, name: a.name, fee: a.fee }));
                return json({ success: true, items, events, deliveryAreas });
            }

            /* ----- Owner events: add, edit, hide, delete (owner only) ----- */
            if (path === "/admin/events" && request.method === "GET") {
                if (!isAdmin(request, env)) return json({ success: false, error: "Not allowed." }, 401);
                const list = [];
                for (const ev of await ownerEvents(env)) {
                    const tickets = [];
                    for (const t of ev.tickets) {
                        const id = ev.id + ":" + t.id;
                        const { sold, held } = await seatCount(env, id);
                        tickets.push({ ...t, sold, left: Math.max(0, t.capacity - sold - held) });
                    }
                    list.push({ ...ev, tickets });
                }
                const samples = [];
                for (const [id, e] of Object.entries(CATALOGUE)) {
                    if (e.capacity !== undefined) samples.push({ id, name: e.name, price: e.price });
                }
                return json({ success: true, events: list, samples, max: MAX_EVENTS });
            }

            if (path === "/admin/events" && request.method === "POST") {
                if (!isAdmin(request, env)) return json({ success: false, error: "Not allowed." }, 401);
                const data = await request.json();
                const existing = data.id ? await env.ORDERS_KV.get("EVENT:" + String(data.id), "json") : null;
                if (data.id && !existing) return json({ success: false, error: "That event no longer exists. Refresh and try again." }, 404);
                if (!existing && (await listKeys(env, "EVENT:")).length >= MAX_EVENTS) {
                    return json({ success: false, error: `You can have up to ${MAX_EVENTS} events. Delete an old one first.` }, 400);
                }
                const checked = await checkEvent(env, data, existing);
                if (checked.error) return json({ success: false, error: checked.error }, 400);
                const ev = checked.event;
                await env.ORDERS_KV.put("EVENT:" + ev.id, JSON.stringify(ev));
                await logEvent(env, "", existing ? "event_updated" : "event_added", "owner " + ip,
                    `${ev.title} (${ev.date})${ev.active === false ? ", hidden" : ""}: ` + ev.tickets.map(t => `${t.name} KES ${t.price} x ${t.capacity}`).join(", "));
                return json({ success: true, event: ev }, existing ? 200 : 201);
            }

            if (path === "/admin/events/delete" && request.method === "POST") {
                if (!isAdmin(request, env)) return json({ success: false, error: "Not allowed." }, 401);
                const data = await request.json();
                const ev = await env.ORDERS_KV.get("EVENT:" + String(data.id || ""), "json");
                if (!ev) return json({ success: false, error: "That event no longer exists." }, 404);
                for (const t of ev.tickets) {
                    const { sold, held } = await seatCount(env, ev.id + ":" + t.id);
                    if (sold > 0) {
                        return json({ success: false, error: "Tickets have been sold for this event, so it can't be deleted. Hide it instead." }, 409);
                    }
                    if (held > 0) {
                        return json({ success: false, error: "Someone is paying for a ticket right now. Hide the event, or try again in 10 minutes." }, 409);
                    }
                }
                await env.ORDERS_KV.delete("EVENT:" + ev.id);
                await logEvent(env, "", "event_deleted", "owner " + ip, `${ev.title} (${ev.date})`);
                return json({ success: true });
            }

            /* ----- Event ticket page (the link in the buyer's email) ----- */
            if (path.startsWith("/ticket/") && request.method === "GET") {
                const code = path.slice("/ticket/".length);
                const t = /^[a-f0-9]{32}$/.test(code) ? await env.ORDERS_KV.get("TICKET:" + code, "json") : null;
                return ticketPage(t, url.origin + path);
            }

            /* ----- Door check-in (owner only) ----- */
            if (path === "/admin/ticket" && request.method === "GET") {
                if (!isAdmin(request, env)) return json({ success: false, error: "Not allowed." }, 401);
                const t = await findTicket(env, url.searchParams.get("q"));
                if (!t) return json({ success: false, error: "No ticket with that number." }, 404);
                return json({ success: true, ticket: ticketView(t) });
            }

            if (path === "/admin/checkin" && request.method === "POST") {
                if (!isAdmin(request, env)) return json({ success: false, error: "Not allowed." }, 401);
                const data = await request.json();
                const t = await findTicket(env, data.q);
                if (!t) return json({ success: false, error: "No ticket with that number." }, 404);
                const want = Math.max(1, Math.min(Number(data.people) || 1, MAX_QTY));
                const left = t.quantity - (t.admitted || 0);
                if (left <= 0) {
                    await logEvent(env, t.orderId, "checkin_refused", "owner " + ip, `${t.number}: already fully used`);
                    return json({ success: false, error: "Already used: all " + t.quantity + " admitted.", ticket: ticketView(t) }, 409);
                }
                const n = Math.min(want, left);
                t.admitted = (t.admitted || 0) + n;
                t.checkins = (t.checkins || []).concat([{ at: new Date().toISOString(), people: n }]);
                await env.ORDERS_KV.put("TICKET:" + t.code, JSON.stringify(t));
                await logEvent(env, t.orderId, "checkin", "owner " + ip, `${t.number}: admitted ${n}, now ${t.admitted} of ${t.quantity}`);
                return json({ success: true, admittedNow: n, ticket: ticketView(t) });
            }

            /* ----- Activity log (owner only) ----- */
            if (path === "/admin/log" && request.method === "GET") {
                if (!isAdmin(request, env)) return json({ success: false, error: "Not allowed." }, 401);
                const want = String(url.searchParams.get("orderId") || "").trim();
                const events = [];
                let cursor;
                do {
                    const page = await env.ORDERS_KV.list({ prefix: "LOG:", cursor });
                    for (const k of page.keys) {
                        const m = k.metadata || {};
                        if (want && m.orderId !== want) continue;
                        events.push({ key: k.name, at: m.at || "", orderId: m.orderId || "", type: m.type || "", source: m.source || "", detail: m.detail || "", hasRaw: !!m.raw });
                    }
                    cursor = page.list_complete ? undefined : page.cursor;
                } while (cursor);
                events.reverse();
                if (want) {
                    for (const e of events) if (e.hasRaw) e.raw = await env.ORDERS_KV.get(e.key);
                }
                return json({ success: true, count: events.length, events: events.slice(0, 3000) });
            }

            if (path === "/admin/summary" && request.method === "GET") {
                if (!isAdmin(request, env)) return json({ success: false, error: "Not allowed." }, 401);
                return json(await adminSummary(env));
            }

            /* ----- Schools & churches ----- */
            if (path === "/fees/student" && request.method === "GET") {
                const s = await getStudent(env, url.searchParams.get("adm"));
                if (!s || !nameMatches(s, url.searchParams.get("name"))) return json({ success: false, error: NO_STUDENT }, 404);
                return json({ success: true, student: await studentView(env, s) });
            }

            if (path === "/fees/orders" && request.method === "POST") {
                const data = await request.json();
                const s = await getStudent(env, data.adm);
                if (!s || !nameMatches(s, data.studentName)) return json({ success: false, error: NO_STUDENT }, 404);
                const payer = String(data.payerName || "").trim().slice(0, 120);
                const amount = Number(data.amount);
                const email = cleanEmail(data.email);
                if (!payer) return json({ success: false, error: "Your name is required." }, 400);
                if (email === false) return json({ success: false, error: "Check the email address." }, 400);
                if (!Number.isInteger(amount) || amount < 1) return json({ success: false, error: "Enter a whole amount of at least KES 1." }, 400);
                const view = await studentView(env, s);
                if (amount > view.balance) return json({ success: false, error: `The amount is more than the balance of KES ${view.balance}.` }, 400);
                const order = newOrder({ name: payer, email }, { id: "fees:" + view.adm, name: "School fees " + view.adm, price: amount, quantity: 1 },
                    amount, "fees", { adm: view.adm, studentName: view.name });
                await env.ORDERS_KV.put("ORDER:" + order.id, JSON.stringify(order));
                await logEvent(env, order.id, "order_created", "customer " + ip, `${order.items[0].name}, KES ${order.total}, by ${order.customer.name}`);
                return json({ success: true, orderId: order.id, order }, 201);
            }

            if (path === "/giving/orders" && request.method === "POST") {
                const data = await request.json();
                const name = String(data.name || "").trim().slice(0, 120);
                const fund = String(data.fund || "");
                const amount = Number(data.amount);
                const email = cleanEmail(data.email);
                if (!name) return json({ success: false, error: "Your name is required." }, 400);
                if (email === false) return json({ success: false, error: "Check the email address." }, 400);
                if (!FUNDS.includes(fund)) return json({ success: false, error: "Choose a fund." }, 400);
                if (!Number.isInteger(amount) || amount < 1 || amount > 500000) return json({ success: false, error: "Enter a whole amount between KES 1 and 500,000." }, 400);
                const order = newOrder({ name, email }, { id: "giving:" + fund, name: "Giving - " + fund, price: amount, quantity: 1 },
                    amount, "giving", { fund });
                await env.ORDERS_KV.put("ORDER:" + order.id, JSON.stringify(order));
                await logEvent(env, order.id, "order_created", "customer " + ip, `${order.items[0].name}, KES ${order.total}, by ${order.customer.name}`);
                return json({ success: true, orderId: order.id, order }, 201);
            }

            if (path === "/reports/school" && request.method === "GET") {
                if (!isAdmin(request, env)) return json({ success: false, error: "Not allowed." }, 401);
                return json(await schoolReport(env));
            }

            if (path === "/admin/students" && request.method === "POST") {
                if (!isAdmin(request, env)) return json({ success: false, error: "Not allowed." }, 401);
                const data = await request.json();
                const list = Array.isArray(data.students) ? data.students : [];
                if (list.length === 0 || list.length > 200) return json({ success: false, error: "Send 1 to 200 students." }, 400);
                let saved = 0;
                for (const st of list) {
                    const adm = String(st.adm || "").trim().toUpperCase();
                    const fee = Number(st.fee), paidBefore = Number(st.paidBefore || 0);
                    if (!/^[A-Z0-9-]{3,20}$/.test(adm) || !st.name || !Number.isInteger(fee) || fee < 1 || !(paidBefore >= 0)) {
                        return json({ success: false, error: "Check student " + (st.adm || "(no number)") + ": adm, name, fee are required." }, 400);
                    }
                    await env.ORDERS_KV.put("STUDENT:" + adm, JSON.stringify({
                        adm, name: String(st.name).slice(0, 120), grade: String(st.grade || "").slice(0, 40),
                        fee, paidBefore, term: String(st.term || TERM).slice(0, 40)
                    }));
                    saved++;
                }
                await logEvent(env, "", "students_uploaded", "owner " + ip, `${saved} student(s) saved`);
                return json({ success: true, saved });
            }

            /* ----- Create an order ----- */
            if (path === "/orders" && request.method === "POST") {
                const data = await request.json();
                const customer = data.customer;
                if (!customer || typeof customer !== "object" || !Array.isArray(data.items) || data.items.length === 0) {
                    return json({ success: false, error: "Customer and items are required." }, 400);
                }
                if (data.items.length > 30) return json({ success: false, error: "Too many items." }, 400);

                // Merge repeated ids, then price each line from the catalogue.
                const wanted = new Map();
                const catalogue = await fullCatalogue(env);
                for (const item of data.items) {
                    const id = String(item && item.id || "");
                    const qty = Number(item && item.quantity);
                    if (!Object.prototype.hasOwnProperty.call(catalogue, id) || catalogue[id].active === false) {
                        return json({ success: false, error: "An item in your cart is no longer available." }, 400);
                    }
                    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
                        return json({ success: false, error: "Invalid quantity." }, 400);
                    }
                    wanted.set(id, (wanted.get(id) || 0) + qty);
                }

                const items = [];
                let total = 0;
                for (const [id, quantity] of wanted) {
                    const entry = catalogue[id];
                    if (entry.capacity !== undefined) {
                        const left = await seatsLeft(env, id, entry);
                        if (quantity > left) {
                            return json({ success: false, error: left > 0
                                ? `Only ${left} seat(s) left for ${entry.name}.`
                                : `${entry.name} is sold out.` }, 409);
                        }
                    }
                    const line = { id, name: entry.name, price: entry.price, quantity };
                    if (entry.capacity !== undefined) line.ticket = true;   // so payment makes a ticket even if the event changes later
                    items.push(line);
                    total += entry.price * quantity;
                }
                if (total < 1) return json({ success: false, error: "Order total must be above zero." }, 400);

                // Delivery fee: only when the page sends a delivery area (pay.priorityfixa.com does; the Stall doesn't).
                let delivery = null;
                if (customer.receive === "delivery" && data.deliveryArea !== undefined && data.deliveryArea !== "") {
                    const areaId = String(data.deliveryArea);
                    const area = Object.prototype.hasOwnProperty.call(DELIVERY_AREAS, areaId) ? DELIVERY_AREAS[areaId] : null;
                    if (!area) return json({ success: false, error: "We don't deliver to that area. Choose another or pick up." }, 400);
                    if (!String(customer.location || "").trim()) return json({ success: false, error: "Add your delivery address." }, 400);
                    delivery = { area: areaId, name: area.name, fee: area.fee };
                    if (area.fee > 0) {
                        items.push({ id: "delivery:" + areaId, name: "Delivery - " + area.name, price: area.fee, quantity: 1, delivery: true });
                        total += area.fee;
                    }
                }

                const orderId = "ORD-" + Date.now() + "-" + randomHex(3);
                const now = new Date().toISOString();
                const order = {
                    id: orderId,
                    customer: {
                        name: String(customer.name || "").slice(0, 120),
                        phone: String(customer.phone || "").slice(0, 20),
                        email: String(customer.email || "").slice(0, 120),
                        location: String(customer.location || "").trim().slice(0, 300)
                    },
                    // How the customer gets the order. Only pages that ask (the Stall) send this.
                    ...(customer.receive === "delivery" || customer.receive === "pickup" ? { receive: customer.receive } : {}),
                    ...(delivery ? { delivery } : {}),
                    items, total, currency: "KES", createdAt: now, updatedAt: now,
                    status: "pending", paymentStatus: "PENDING"
                };
                await env.ORDERS_KV.put("ORDER:" + orderId, JSON.stringify(order));
                await logEvent(env, orderId, "order_created", "customer " + ip,
                    items.map(i => `${i.quantity} x ${i.name}`).join(", ") + `, KES ${total}, by ${order.customer.name} ${order.customer.phone}`);
                return json({ success: true, orderId, order }, 201);
            }

            /* ----- List all orders (owner only) ----- */
            if (path === "/orders" && request.method === "GET") {
                if (!isAdmin(request, env)) return json({ success: false, error: "Not allowed." }, 401);
                const orders = [];
                let cursor;
                do {
                    const page = await env.ORDERS_KV.list({ prefix: "ORDER:", cursor });
                    for (const key of page.keys) {
                        const o = await env.ORDERS_KV.get(key.name, "json");
                        if (o) orders.push(o);
                    }
                    cursor = page.list_complete ? undefined : page.cursor;
                } while (cursor);
                orders.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
                return json({ success: true, count: orders.length, orders });
            }

            /* ----- Payment status: the checkout page uses /orders/status?orderId=... ----- */
            if (request.method === "GET" && (path === "/orders/status" || path.startsWith("/payments/status/"))) {
                const orderId = path === "/orders/status"
                    ? String(url.searchParams.get("orderId") || "").trim()
                    : decodeURIComponent(path.replace("/payments/status/", "")).trim();
                if (!orderId) return json({ success: false, error: "Order ID is required." }, 400);
                const [body, status] = await paymentStatus(env, orderId, url.origin);
                if (body.order) body.order = withoutLocation(body.order);
                if (body.order && body.order.ticket) body.ticketUrl = url.origin + "/ticket/" + body.order.ticket.code;
                return json(body, status);
            }

            /* ----- One order ----- */
            if (path.startsWith("/orders/") && request.method === "GET") {
                const orderId = decodeURIComponent(path.replace("/orders/", "")).trim();
                if (!orderId) return json({ success: false, error: "Order ID is required." }, 400);
                const order = await env.ORDERS_KV.get("ORDER:" + orderId, "json");
                if (!order) return json({ success: false, error: "Order not found." }, 404);
                return json({ success: true, order: isAdmin(request, env) ? order : withoutLocation(order) });
            }

            /* ----- Start an M-Pesa prompt ----- */
            if (path === "/payments/mpesa" && request.method === "POST") {
                const data = await request.json();
                const orderId = String(data.orderId || "").trim();
                const amount = Number(data.amount);
                const phone = normalizePhoneNumber(data.phone);

                if (!orderId) return json({ success: false, error: "Order ID is required." }, 400);
                if (!Number.isFinite(amount) || amount < 1) return json({ success: false, error: "A valid payment amount is required." }, 400);
                if (!/^254[71]\d{8}$/.test(phone)) return json({ success: false, error: "Invalid Kenyan phone number." }, 400);

                const order = await env.ORDERS_KV.get("ORDER:" + orderId, "json");
                if (!order) return json({ success: false, error: "Order not found." }, 404);
                if (order.paymentStatus === "PAID") return json({ success: false, error: "This order is already paid." }, 409);
                if (Math.round(Number(order.total)) !== Math.round(amount)) {
                    return json({ success: false, error: "Payment amount does not match order total." }, 400);
                }

                if (order.kind === "fees") {
                    const st = await getStudent(env, order.meta && order.meta.adm);
                    if (!st || order.total > (await studentView(env, st)).balance) {
                        return json({ success: false, error: "The amount is more than the balance." }, 409);
                    }
                }

                // One prompt at a time: a second press (or a second order) on the same phone must wait.
                const busy = "A payment prompt was already sent to this phone. Approve or cancel it on your phone, then try again in a minute.";
                const prev = await env.ORDERS_KV.get("ORDER_PAYMENT:" + orderId, "json");
                const lock = await env.ORDERS_KV.get("PROMPT_PENDING:" + phone, "json");
                const recent = (t) => t && Date.now() - t < PROMPT_WAIT_MS;
                if ((lock && recent(lock.at)) || (prev && prev.status === "PENDING" && recent(Date.parse(prev.createdAt)))) {
                    await logEvent(env, orderId, "prompt_blocked", "customer " + ip,
                        `Refused a new prompt to ${phone}: one is still waiting` + (lock && lock.orderId !== orderId ? ` (order ${lock.orderId})` : ""));
                    return json({ success: false, code: "PROMPT_PENDING", pendingOrderId: (lock && lock.orderId) || orderId, error: busy }, 409);
                }
                // Keep the seats for this buyer before asking for money.
                const seatProblem = await holdSeats(env, order);
                if (seatProblem) {
                    await logEvent(env, orderId, "seats_refused", "customer " + ip, seatProblem);
                    return json({ success: false, code: "SOLD_OUT", error: seatProblem }, 409);
                }
                await env.ORDERS_KV.put("PROMPT_PENDING:" + phone, JSON.stringify({ orderId, at: Date.now() }), { expirationTtl: 120 });

                const base = mpesaBase(env);
                const token = await getToken(env);
                if (!token) {
                    await env.ORDERS_KV.delete("PROMPT_PENDING:" + phone);
                    await releaseSeats(env, order);
                    await logEvent(env, orderId, "prompt_failed", "worker", "Could not obtain M-Pesa access token");
                    return json({ success: false, error: "M-Pesa is not responding right now. Please try again in a few minutes." }, 502);
                }

                const timestamp = getTimestamp();
                const password = btoa(env.MPESA_SHORTCODE + env.MPESA_PASSKEY + timestamp);
                let callbackUrl = env.MPESA_CALLBACK_URL || url.origin + "/mpesa/callback";
                if (env.CALLBACK_SECRET && !callbackUrl.includes("key=")) {
                    callbackUrl += (callbackUrl.includes("?") ? "&" : "?") + "key=" + encodeURIComponent(env.CALLBACK_SECRET);
                }

                const stk = await askMpesa("prompt", base + "/mpesa/stkpush/v1/processrequest", {
                    method: "POST",
                    headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
                    body: JSON.stringify({
                        BusinessShortCode: env.MPESA_SHORTCODE, Password: password, Timestamp: timestamp,
                        TransactionType: "CustomerPayBillOnline", Amount: Math.round(amount),
                        PartyA: phone, PartyB: env.MPESA_SHORTCODE, PhoneNumber: phone,
                        CallBackURL: callbackUrl, AccountReference: orderId.slice(0, 12),
                        TransactionDesc: "PriorityFixa Order"
                    })
                });
                if (!stk.data) {
                    // 4xx: Safaricom refused, so no prompt was sent and the phone may try again straight away.
                    // Anything else is unclear: keep the one-minute wait, in case a prompt did go out.
                    if (stk.status >= 400 && stk.status < 500) {
                        await env.ORDERS_KV.delete("PROMPT_PENDING:" + phone);
                        await releaseSeats(env, order);
                    }
                    await logEvent(env, orderId, "prompt_unclear", "mpesa", `Safaricom did not send a proper reply (status ${stk.status || "none"})`, stk.text);
                    return json({ success: false, code: "MPESA_UNAVAILABLE", error: "M-Pesa is not responding right now. If a payment prompt appears on your phone, cancel it. Then try again in a few minutes." }, 503);
                }
                const stkData = stk.data;
                console.log("STK_RESPONSE", JSON.stringify({ orderId, code: stkData.ResponseCode }));
                if (!stk.ok || stkData.ResponseCode !== "0") {
                    await env.ORDERS_KV.delete("PROMPT_PENDING:" + phone);
                    await releaseSeats(env, order);
                    await logEvent(env, orderId, "prompt_failed", "mpesa", stkData.errorMessage || stkData.ResponseDescription || "STK push refused", JSON.stringify(stkData));
                    return json({ success: false, error: "M-Pesa could not send the payment prompt. Check the number and try again." }, 502);
                }
                await logEvent(env, orderId, "prompt_sent", "customer " + ip, `KES ${Math.round(amount)} to ${phone}, checkout ${stkData.CheckoutRequestID}`, JSON.stringify(stkData));

                const now = new Date().toISOString();
                const payment = {
                    orderId, checkoutRequestId: stkData.CheckoutRequestID, merchantRequestId: stkData.MerchantRequestID,
                    amount: Math.round(amount), phone, status: "PENDING", resultCode: null, resultDescription: null,
                    createdAt: now, updatedAt: now
                };
                await env.ORDERS_KV.put("ORDER_PAYMENT:" + orderId, JSON.stringify(payment));
                await env.ORDERS_KV.put("CHECKOUT_ORDER:" + stkData.CheckoutRequestID, orderId);

                order.paymentStatus = "PENDING";
                order.payment = { checkoutRequestId: stkData.CheckoutRequestID, merchantRequestId: stkData.MerchantRequestID, status: "PENDING" };
                order.updatedAt = now;
                await env.ORDERS_KV.put("ORDER:" + orderId, JSON.stringify(order));

                return json({ success: true, message: "STK Push initiated successfully.", orderId, payment, mpesa: stkData });
            }

            /* ----- Safaricom calls this when the customer answers the prompt ----- */
            if (path === "/mpesa/callback" && request.method === "POST") {
                const ok = { ResultCode: 0, ResultDesc: "Callback received." };
                const rawBody = await request.text();
                if (env.CALLBACK_SECRET && url.searchParams.get("key") !== env.CALLBACK_SECRET) {
                    console.warn("MPESA_CALLBACK_BAD_KEY");
                    await logEvent(env, "", "callback_rejected", "unknown " + ip, "Wrong or missing callback key", rawBody);
                    return json(ok);
                }
                let cb = null;
                try { cb = JSON.parse(rawBody)?.Body?.stkCallback; } catch (e) { cb = null; }
                if (!cb) { await logEvent(env, "", "callback_unreadable", "mpesa " + ip, "Callback body could not be read", rawBody); return json(ok); }

                const resultCode = Number(cb.ResultCode);
                const resultDesc = String(cb.ResultDesc || "");
                const checkoutRequestId = String(cb.CheckoutRequestID || "");
                const orderId = await env.ORDERS_KV.get("CHECKOUT_ORDER:" + checkoutRequestId);
                if (!orderId) {
                    console.error("MPESA_CALLBACK_ORDER_NOT_FOUND", checkoutRequestId);
                    await logEvent(env, "", "callback_unmatched", "mpesa " + ip, `No order for checkout ${checkoutRequestId}, result ${resultCode}`, rawBody);
                    return json(ok);
                }
                await logEvent(env, orderId, "callback_received", "mpesa " + ip, `Result ${resultCode}: ${resultDesc} (checkout ${checkoutRequestId})`, rawBody);

                // The prompt has been answered: the phone may get a new one straight away.
                const pay0 = await env.ORDERS_KV.get("ORDER_PAYMENT:" + orderId, "json");
                if (pay0 && pay0.phone) {
                    const lk = await env.ORDERS_KV.get("PROMPT_PENDING:" + pay0.phone, "json");
                    if (lk && lk.orderId === orderId) await env.ORDERS_KV.delete("PROMPT_PENDING:" + pay0.phone);
                }

                if (resultCode === 0) {
                    // Don't take the message's word for it: ask Safaricom whether this prompt was really paid.
                    const check = await queryMpesaStatus(checkoutRequestId, env);
                    if (!check.success || check.resultCode !== 0) {
                        await logEvent(env, orderId, "callback_unconfirmed", "mpesa " + ip,
                            `Safaricom did not confirm this payment (${check.success ? "result " + check.resultCode + ": " + check.resultDescription : check.resultDescription}). Left pending.`);
                        return json(ok);
                    }
                    const meta = {};
                    for (const it of (cb.CallbackMetadata?.Item || [])) meta[it.Name] = it.Value;
                    await markPaid(env, orderId, {
                        resultCode: 0, resultDescription: resultDesc,
                        receipt: meta.MpesaReceiptNumber || null, paidAmount: meta.Amount ?? null,
                        paidPhone: meta.PhoneNumber ?? null, transactionDate: meta.TransactionDate ?? null,
                        checkoutRequestId, source: "callback"
                    }, url.origin);
                } else {
                    await markFailed(env, orderId, resultCode, resultDesc, checkoutRequestId, "callback");
                }
                return json(ok);
            }

            return json({ success: false, error: "Endpoint not found." }, 404);

        } catch (error) {
            console.error("UNHANDLED_ERROR", error);
            return json({ success: false, error: "Something went wrong. Please try again." }, 500);
        }
    }
};

/* ---------- Payment state ---------- */

async function paymentStatus(env, orderId, origin) {
    const order = await env.ORDERS_KV.get("ORDER:" + orderId, "json");
    if (!order) return [{ success: false, error: "Order not found." }, 404];
    let payment = await env.ORDERS_KV.get("ORDER_PAYMENT:" + orderId, "json");

    if (order.paymentStatus === "PAID" || payment?.status === "PAID") {
        return [{ success: true, orderId, status: "payment_success", orderStatus: order.status,
                  paymentStatus: "PAID", order, payment: payment || null }];
    }

    if (payment?.checkoutRequestId && payment.status === "PENDING" && await mayQueryMpesa(env, orderId)) {
        const q = await queryMpesaStatus(payment.checkoutRequestId, env);
        if (!q.success) await noteQueryProblem(env, orderId, q.resultDescription);
        const age = Date.now() - Date.parse(payment.createdAt || 0);
        if (q.success && q.resultCode === 0 && age >= POLL_MARK_AFTER_MS) {
            // The callback normally arrives first. Only if it hasn't by now does the status check record the payment.
            const done = await markPaid(env, orderId, { resultCode: 0, resultDescription: q.resultDescription,
                checkoutRequestId: payment.checkoutRequestId, source: "status_check" }, origin);
            if (done.payment?.status !== "PAID") {
                return [{ success: true, orderId, status: "payment_pending", orderStatus: done.order?.status,
                          paymentStatus: done.order?.paymentStatus, order: done.order, payment: done.payment }];
            }
            return [{ success: true, orderId, status: "payment_success", orderStatus: "paid",
                      paymentStatus: "PAID", order: done.order, payment: done.payment }];
        }
        if (q.success && q.resultCode !== null && q.resultCode !== 0 && KNOWN_FAILURE_CODES.has(q.resultCode)) {
            const done = await markFailed(env, orderId, q.resultCode, q.resultDescription, payment.checkoutRequestId, "status_check");
            return [{ success: true, orderId, status: "payment_failed", orderStatus: "payment_failed",
                      paymentStatus: "FAILED", order: done.order, payment: done.payment }];
        }
    }

    if (payment?.status === "FAILED") {
        return [{ success: true, orderId, status: "payment_failed", orderStatus: "payment_failed",
                  paymentStatus: "FAILED", order, payment }];
    }

    return [{ success: true, orderId, status: "payment_pending", orderStatus: order.status,
              paymentStatus: order.paymentStatus, order, payment: payment || null }];
}

/* Safaricom refuses status checks that come too often ("Spike arrest"), which left the checkout page
   waiting forever. The page asks every few seconds; the Worker now asks Safaricom at most once per
   QUERY_EVERY_MS for each order, and writes a failed check to the activity log (once per new reason). */
const QUERY_EVERY_MS = 10000;
async function mayQueryMpesa(env, orderId) {
    const last = await env.ORDERS_KV.get("STK_QUERY:" + orderId, "json");
    if (last && Date.now() - last.at < QUERY_EVERY_MS) return false;
    await env.ORDERS_KV.put("STK_QUERY:" + orderId, JSON.stringify({ at: Date.now(), problem: last && last.problem || "" }), { expirationTtl: 3600 });
    return true;
}
async function noteQueryProblem(env, orderId, why) {
    const last = await env.ORDERS_KV.get("STK_QUERY:" + orderId, "json") || { at: Date.now() };
    if (last.problem === why) return;
    last.problem = why;
    await env.ORDERS_KV.put("STK_QUERY:" + orderId, JSON.stringify(last), { expirationTtl: 3600 });
    await logEvent(env, orderId, "status_check_failed", "worker", "Could not ask Safaricom about this payment: " + why);
}

async function markPaid(env, orderId, d, origin) {
    const order = await env.ORDERS_KV.get("ORDER:" + orderId, "json");
    const payment = await env.ORDERS_KV.get("ORDER_PAYMENT:" + orderId, "json");
    if (!order || !payment) return { order, payment };
    const src = d.source || "worker";
    const now = new Date().toISOString();

    if (payment.status === "PAID") {
        // Already paid. Same prompt again (callback after a status check, or a repeated callback): nothing to do,
        // except keep the receipt number if we didn't have it yet. A different prompt or receipt: an extra payment.
        const sameCheckout = !d.checkoutRequestId || d.checkoutRequestId === (payment.paidCheckoutRequestId || payment.checkoutRequestId);
        const sameReceipt = !d.receipt || !payment.mpesaReceiptNumber || d.receipt === payment.mpesaReceiptNumber;
        if (sameCheckout && sameReceipt) {
            if (d.receipt && !payment.mpesaReceiptNumber) {
                payment.mpesaReceiptNumber = d.receipt;
                order.payment = { ...(order.payment || {}), mpesaReceiptNumber: d.receipt };
                await env.ORDERS_KV.put("ORDER_PAYMENT:" + orderId, JSON.stringify(payment));
                await env.ORDERS_KV.put("ORDER:" + orderId, JSON.stringify(order));
                await logEvent(env, orderId, "receipt_added", src, `M-Pesa receipt ${d.receipt}`);
            } else {
                await logEvent(env, orderId, "duplicate_ignored", src, "Payment already recorded; nothing done twice");
            }
            return { order, payment };
        }
        await recordExtraPayment(env, order, payment, d);
        return { order, payment };
    }

    // Claim the order so that a callback and a status check arriving together don't both process it.
    const claimKey = "PAID_CLAIM:" + orderId;
    const claim = await env.ORDERS_KV.get(claimKey, "json");
    if (claim && Date.now() - claim.at < 60000) {
        await logEvent(env, orderId, "duplicate_ignored", src, "Already being processed by " + claim.src);
        return { order, payment };
    }
    const nonce = randomHex(8);
    await env.ORDERS_KV.put(claimKey, JSON.stringify({ at: Date.now(), src, nonce }), { expirationTtl: 3600 });
    // Storage has no locks: wait a moment, then check that our claim is the one that stuck.
    await new Promise(r => setTimeout(r, CLAIM_SETTLE_MS));
    const won = await env.ORDERS_KV.get(claimKey, "json");
    if (!won || won.nonce !== nonce) {
        await logEvent(env, orderId, "duplicate_ignored", src, "Another request is processing this payment");
        return { order, payment };
    }

    // The callback must report the amount we asked for.
    if (d.paidAmount !== null && d.paidAmount !== undefined && Math.round(Number(d.paidAmount)) !== Math.round(Number(payment.amount))) {
        console.error("PAYMENT_AMOUNT_MISMATCH", JSON.stringify({ orderId, expected: payment.amount, got: d.paidAmount }));
        payment.status = "REVIEW";
        payment.resultDescription = "Paid amount did not match the order. Check manually.";
        payment.updatedAt = now;
        await env.ORDERS_KV.put("ORDER_PAYMENT:" + orderId, JSON.stringify(payment));
        await logEvent(env, orderId, "amount_mismatch", src, `Expected KES ${payment.amount}, M-Pesa reported KES ${d.paidAmount}, receipt ${d.receipt || "none"}`);
        await notifyOwnerEmail(env, `Check payment - ${orderId}`,
            `Order ${orderId} expected KES ${payment.amount} but M-Pesa reported KES ${d.paidAmount}.`);
        return { order, payment };
    }

    payment.status = "PAID";
    payment.paidCheckoutRequestId = d.checkoutRequestId || payment.checkoutRequestId;
    payment.paidVia = src;
    payment.resultCode = d.resultCode;
    payment.resultDescription = d.resultDescription || "The service request is processed successfully.";
    payment.updatedAt = now;
    if (d.receipt) payment.mpesaReceiptNumber = d.receipt;
    if (d.paidAmount != null) payment.paidAmount = d.paidAmount;
    if (d.paidPhone != null) payment.paidPhone = d.paidPhone;
    if (d.transactionDate != null) payment.transactionDate = d.transactionDate;

    order.paymentStatus = "PAID";
    order.status = "paid";
    order.updatedAt = now;
    order.payment = {
        checkoutRequestId: payment.paidCheckoutRequestId, merchantRequestId: payment.merchantRequestId,
        resultCode: d.resultCode, resultDescription: payment.resultDescription, status: "PAID"
    };
    if (d.receipt) order.payment.mpesaReceiptNumber = d.receipt;

    // Event tickets in the order: give the buyer one ticket (covering all their seats).
    const ticketItems = order.items.filter(isTicketLine);
    let ticket = null;
    if (ticketItems.length) {
        ticket = {
            code: randomHex(16),
            number: "TKT-" + randomHex(3).toUpperCase(),
            orderId, name: order.customer?.name || "", phone: order.customer?.phone || "", email: order.customer?.email || "",
            items: ticketItems.map(i => ({ name: i.name, quantity: i.quantity })),
            quantity: ticketItems.reduce((n, i) => n + i.quantity, 0),
            admitted: 0, receipt: d.receipt || null, createdAt: now
        };
        order.ticket = { code: ticket.code, number: ticket.number };
        await env.ORDERS_KV.put("TICKET:" + ticket.code, JSON.stringify(ticket));
        await env.ORDERS_KV.put("TICKETNO:" + ticket.number, ticket.code);
    }

    // Save first so a second caller sees PAID, then count seats and tell the owner.
    await env.ORDERS_KV.put("ORDER_PAYMENT:" + orderId, JSON.stringify(payment));
    await env.ORDERS_KV.put("ORDER:" + orderId, JSON.stringify(order));
    await logEvent(env, orderId, "paid", src, `KES ${d.paidAmount ?? payment.amount}, receipt ${d.receipt || "pending"}, phone ${d.paidPhone ?? payment.phone}`);
    if (ticket) await logEvent(env, orderId, "ticket_created", "worker", `${ticket.number} for ${ticket.quantity} ${ticket.quantity === 1 ? "person" : "people"}`);

    await sellSeats(env, order);

    if (order.kind === "fees" && order.meta && order.meta.adm) {
        const key = "FEEPAID:" + order.meta.adm;
        const n = Number(await env.ORDERS_KV.get(key)) || 0;
        await env.ORDERS_KV.put(key, String(n + Math.round(Number(order.total))));
    }

    await notifyOwnerEmail(env, `Payment received - ${orderId}`,
        `Order: ${orderId}\nAmount: KES ${d.paidAmount ?? payment.amount}\nCustomer: ${order.customer?.name || "N/A"}\n` +
        `Phone: ${d.paidPhone ?? payment.phone}\nReceipt: ${d.receipt || "N/A"}\nItems: ` +
        order.items.map(i => `${i.quantity} x ${i.name}`).join(", ") +
        (receiveText(order) ? `\n${order.receive ? "" : "Location: "}${receiveText(order)}` : "") +
        (ticket ? `\nTicket: ${ticket.number}` : ""));

    if (ticket) {
        const r = await sendTicketEmail(env, ticket, (origin || DEFAULT_ORIGIN) + "/ticket/" + ticket.code);
        if (r !== undefined) await logEvent(env, orderId, r ? "ticket_emailed" : "email_failed", "worker", `Ticket ${ticket.number} to ${ticket.email}`);
    }
    if ((order.kind === "fees" || order.kind === "giving") && order.customer?.email) {
        const r = await sendReceiptEmail(env, order, payment, d);
        if (r !== undefined) await logEvent(env, orderId, r ? "receipt_emailed" : "email_failed", "worker", `Receipt to ${order.customer.email}`);
    }

    return { order, payment };
}

async function markFailed(env, orderId, resultCode, resultDescription, checkoutRequestId, src) {
    const order = await env.ORDERS_KV.get("ORDER:" + orderId, "json");
    const payment = await env.ORDERS_KV.get("ORDER_PAYMENT:" + orderId, "json");
    if (!order || !payment || payment.status === "PAID") return { order, payment }; // never undo a paid order
    if (checkoutRequestId && payment.checkoutRequestId && checkoutRequestId !== payment.checkoutRequestId) {
        // An older prompt for this order was cancelled; a newer one may still be waiting. Leave the order alone.
        await logEvent(env, orderId, "old_prompt_failed", src || "worker", `Earlier prompt ${checkoutRequestId}: ${resultDescription}`);
        return { order, payment };
    }
    const now = new Date().toISOString();
    payment.status = "FAILED"; payment.resultCode = resultCode; payment.resultDescription = resultDescription; payment.updatedAt = now;
    order.paymentStatus = "FAILED"; order.status = "payment_failed"; order.updatedAt = now;
    await env.ORDERS_KV.put("ORDER_PAYMENT:" + orderId, JSON.stringify(payment));
    await env.ORDERS_KV.put("ORDER:" + orderId, JSON.stringify(order));
    await releaseSeats(env, order);
    await logEvent(env, orderId, "payment_failed", src || "worker", `Result ${resultCode}: ${resultDescription}`);
    return { order, payment };
}

async function recordExtraPayment(env, order, payment, d) {
    const orderId = order.id;
    const ref = d.receipt || d.checkoutRequestId || randomHex(4);
    const key = "EXTRA:" + orderId + ":" + ref;
    if (await env.ORDERS_KV.get(key)) {
        await logEvent(env, orderId, "duplicate_ignored", d.source || "worker", `Extra payment ${ref} already recorded`);
        return;
    }
    const extra = { orderId, at: new Date().toISOString(), amount: d.paidAmount ?? payment.amount, receipt: d.receipt || null,
        phone: d.paidPhone ?? payment.phone, checkoutRequestId: d.checkoutRequestId || null, refunded: false };
    await env.ORDERS_KV.put(key, JSON.stringify(extra));
    order.extraPayments = (order.extraPayments || []).concat([extra]);
    await env.ORDERS_KV.put("ORDER:" + orderId, JSON.stringify(order));
    await logEvent(env, orderId, "extra_payment", d.source || "worker",
        `Second payment of KES ${extra.amount}, receipt ${extra.receipt || "unknown"}, phone ${extra.phone}. Refund needed.`);
    await notifyOwnerEmail(env, `Refund needed - ${orderId}`,
        `Order ${orderId} was already paid (receipt ${payment.mpesaReceiptNumber || "N/A"}), but M-Pesa reported another payment.\n` +
        `Amount: KES ${extra.amount}\nReceipt: ${extra.receipt || "N/A"}\nPhone: ${extra.phone}\nCustomer: ${order.customer?.name || "N/A"}\n` +
        `Please refund this second payment from your M-Pesa account.`);
}

async function logEvent(env, orderId, type, source, detail, raw) {
    try {
        const at = new Date().toISOString();
        const metadata = { at, orderId: orderId || "", type, source: String(source || "").slice(0, 80),
            detail: String(detail || "").slice(0, 600), raw: raw ? 1 : 0 };
        await env.ORDERS_KV.put("LOG:" + at + ":" + randomHex(3), raw ? String(raw).slice(0, 25000) : "-", { metadata });
    } catch (error) { console.error("LOG_ERROR", error.message); }
}

/* ---------- Owner events ---------- */

async function ownerEvents(env) {
    const list = [];
    for (const name of await listKeys(env, "EVENT:")) {
        const ev = await env.ORDERS_KV.get(name, "json");
        if (ev) list.push(ev);
    }
    return list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

// CATALOGUE plus a line for every ticket of every owner event ("eventId:ticketId").
async function fullCatalogue(env, owner) {
    const all = { ...CATALOGUE };
    for (const ev of owner || await ownerEvents(env)) {
        for (const t of ev.tickets) {
            all[ev.id + ":" + t.id] = { name: ev.title + " - " + t.name, price: t.price, capacity: t.capacity, sold: 0,
                active: ev.active !== false };
        }
    }
    return all;
}

function isTicketLine(item) {
    return item.ticket === true || CATALOGUE[item.id]?.capacity !== undefined;
}

// What the Events page needs to show an owner event (same shape as events.js).
function publicEvent(ev) {
    return { id: ev.id, title: ev.title, description: ev.description, date: ev.date, time: ev.time,
        venueName: ev.venueName, isOnline: ev.isOnline, lat: null, lng: null, image: ev.image, fromOwner: true,
        tickets: ev.tickets.map(t => ({ id: t.id, name: t.name, price: t.price, capacity: t.capacity, sold: 0, note: t.note })) };
}

const DEFAULT_EVENT_IMAGE = "https://images.pexels.com/photos/2774556/pexels-photo-2774556.jpeg?auto=compress&cs=tinysrgb&w=600&h=400&fit=crop";

function slugify(v) {
    return String(v || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

// Checks what the dashboard sent and returns { event } or { error }.
async function checkEvent(env, d, existing) {
    const text = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
    const title = text(d.title, 120);
    const date = text(d.date, 10);
    const time = text(d.time, 60);
    const isOnline = d.isOnline === true;
    const venueName = text(d.venueName, 120) || (isOnline ? "Online" : "");
    const description = String(d.description == null ? "" : d.description).trim().slice(0, 2000);
    let image = text(d.image, 500);

    if (!title) return { error: "Give the event a name." };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date + "T00:00:00Z"))) return { error: "Choose the event date." };
    if (!venueName) return { error: "Where is it? Add the venue, or tick Online." };
    if (image && !/^https:\/\/[^\s"'<>()\\]+$/.test(image)) return { error: "The photo must be a web link that starts with https://" };
    if (!image) image = DEFAULT_EVENT_IMAGE;

    const list = Array.isArray(d.tickets) ? d.tickets : [];
    if (list.length < 1 || list.length > 6) return { error: "Add 1 to 6 ticket types." };
    const id = existing ? existing.id : "evt-" + (slugify(title) || "event") + "-" + randomHex(2);
    const tickets = [];
    const used = new Set();
    for (const t of list) {
        const name = text(t && t.name, 60);
        const price = Number(t && t.price);
        const capacity = Number(t && t.capacity);
        if (!name) return { error: "Every ticket type needs a name." };
        if (!Number.isInteger(price) || price < 0 || price > 1000000) return { error: `${name}: the price must be a whole number of shillings (0 for free).` };
        if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100000) return { error: `${name}: seats must be a whole number from 1.` };
        let tid = existing && t.id && existing.tickets.some(x => x.id === t.id) ? String(t.id) : slugify(name) || "ticket";
        while (used.has(tid)) tid += "-2";
        used.add(tid);
        const { sold } = await seatCount(env, id + ":" + tid);
        if (capacity < sold) return { error: `${name}: ${sold} seats are already sold, so seats can't be fewer than ${sold}.` };
        tickets.push({ id: tid, name, price, capacity, note: text(t && t.note, 80) });
    }
    if (existing) {
        for (const old of existing.tickets) {
            if (used.has(old.id)) continue;
            if ((await seatCount(env, id + ":" + old.id)).sold > 0) {
                return { error: `${old.name} has sold tickets, so it can't be removed. Set its seats to what has sold instead.` };
            }
        }
    }

    const now = new Date().toISOString();
    return { event: { id, title, description, date, time, venueName, isOnline, image, tickets,
        active: d.active !== false, createdAt: existing ? existing.createdAt : now, updatedAt: now } };
}

/* ---------- Seats ---------- */

async function seatsLeft(env, id, entry) {
    const { sold, held } = await seatCount(env, id);
    return Math.max(0, entry.capacity - (entry.sold || 0) - sold - held);
}

const soldInKv = async (env, id) => Number(await env.ORDERS_KV.get("SEATS_SOLD:" + id)) || 0;

// sold: paid here (not counting the catalogue's starting count). held: someone is paying right now.
async function seatCount(env, id) {
    if (!env.SEAT_GUARD) return { sold: await soldInKv(env, id), held: 0 };
    return askSeatGuard(env, id, { action: "count" });
}

async function askSeatGuard(env, id, message) {
    const guard = env.SEAT_GUARD.get(env.SEAT_GUARD.idFromName(id));
    const res = await guard.fetch("https://seat-guard/", {
        method: "POST", body: JSON.stringify({ ...message, soldBefore: await soldInKv(env, id) })
    });
    if (!res.ok) throw new Error("SeatGuard answered " + res.status);
    return res.json();
}

// Holds every ticket in the order, or none. Returns the reason when it can't, otherwise null.
async function holdSeats(env, order) {
    const lines = order.items.filter(isTicketLine);
    if (!lines.length) return null;
    if (!env.SEAT_GUARD) { console.warn("SEAT_GUARD is missing: seats are not held. Deploy with wrangler.toml."); return null; }
    const catalogue = await fullCatalogue(env);
    let problem = null;
    for (const item of lines) {
        const entry = Object.prototype.hasOwnProperty.call(catalogue, item.id) ? catalogue[item.id] : null;
        if (!entry || entry.active === false || entry.capacity === undefined) { problem = `${item.name} is no longer available.`; break; }
        const r = await askSeatGuard(env, item.id, { action: "hold", orderId: order.id, quantity: item.quantity,
            seats: entry.capacity - (entry.sold || 0) });
        if (!r.ok) { problem = r.left > 0 ? `Only ${r.left} seat(s) left for ${item.name}.` : `${item.name} is sold out.`; break; }
    }
    if (problem) await releaseSeats(env, order);
    return problem;
}

// If this fails, the hold simply runs out after HOLD_MS.
async function releaseSeats(env, order) {
    if (!env.SEAT_GUARD) return;
    for (const item of order.items.filter(isTicketLine)) {
        try { await askSeatGuard(env, item.id, { action: "release", orderId: order.id }); }
        catch (error) { console.error("SEAT_RELEASE_ERROR", error.message); }
    }
}

// Counts paid seats. A problem here must never stop the buyer's ticket from being sent.
async function sellSeats(env, order) {
    const lines = order.items.filter(isTicketLine);
    if (!lines.length) return;
    const catalogue = await fullCatalogue(env).catch(() => CATALOGUE);
    for (const item of lines) {
        try {
            const key = "SEATS_SOLD:" + item.id;
            if (!env.SEAT_GUARD) {
                await env.ORDERS_KV.put(key, String(await soldInKv(env, item.id) + item.quantity));
                continue;
            }
            const entry = catalogue[item.id];
            const r = await askSeatGuard(env, item.id, { action: "sell", orderId: order.id, quantity: item.quantity,
                seats: entry ? entry.capacity - (entry.sold || 0) : Number.MAX_SAFE_INTEGER });
            // A copy of the count, in case an earlier version of this Worker is put back.
            await env.ORDERS_KV.put(key, String(r.sold)).catch(error => console.warn("SEAT_COPY_SKIPPED", error.message));
            if (r.over > 0) {
                await logEvent(env, order.id, "oversold", "worker", `${item.name}: ${r.over} more sold than there are seats (paid after the hold ran out)`);
                await notifyOwnerEmail(env, `Oversold - ${item.name}`,
                    `Order ${order.id} was paid after its seats were given to someone else.\n${item.name} is now ${r.over} seat(s) over. Add a seat or refund the buyer.`);
            }
        } catch (error) {
            console.error("SEAT_COUNT_ERROR", error.message);
            await logEvent(env, order.id, "seat_count_failed", "worker", `${item.quantity} x ${item.name} was paid but not counted: ${error.message}`);
        }
    }
}


/* ---------- Schools & churches helpers ---------- */

function newOrder(customer, item, total, kind, meta) {
    const now = new Date().toISOString();
    return {
        id: "ORD-" + Date.now() + "-" + randomHex(3),
        customer: { name: customer.name, phone: "", email: customer.email || "" },
        items: [item], total, currency: "KES", createdAt: now, updatedAt: now,
        status: "pending", paymentStatus: "PENDING", kind, meta
    };
}

/* Order lookups by id are open to the checkout page, so they leave out the customer's address. */
function withoutLocation(order) {
    if (!order.customer) return order;
    const { location, ...customer } = order.customer;
    return { ...order, customer };
}

/* "Delivery: Kilimani, Argwings Kodhek Rd" or "Pickup: today at 5pm", for the owner. */
function receiveText(order) {
    const address = String((order.customer || {}).location || "").replace(/\s+/g, " ");
    const where = order.delivery && order.delivery.name ? order.delivery.name + (address ? ", " + address : "") : address;
    const how = order.receive === "delivery" ? "Delivery" : order.receive === "pickup" ? "Pickup" : "";
    return how && where ? how + ": " + where : how || where;
}

async function listKeys(env, prefix) {
    const names = [];
    let cursor;
    do {
        const page = await env.ORDERS_KV.list({ prefix, cursor });
        for (const k of page.keys) names.push(k.name);
        cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return names;
}

async function allStudents(env) {
    const names = await listKeys(env, "STUDENT:");
    if (names.length === 0) {
        return Object.entries(SAMPLE_STUDENTS).map(([adm, s]) => ({ adm, ...s }));
    }
    const out = [];
    for (const n of names) { const s = await env.ORDERS_KV.get(n, "json"); if (s) out.push(s); }
    return out;
}

async function getStudent(env, admRaw) {
    const adm = String(admRaw || "").trim().toUpperCase();
    if (!/^[A-Z0-9-]{3,20}$/.test(adm)) return null;
    const s = await env.ORDERS_KV.get("STUDENT:" + adm, "json");
    if (s) return s;
    const any = await env.ORDERS_KV.list({ prefix: "STUDENT:", limit: 1 });
    if (any.keys.length === 0 && SAMPLE_STUDENTS[adm]) return { adm, ...SAMPLE_STUDENTS[adm] };
    return null;
}

// The payer must also know one of the student's names, so admission numbers alone can't be guessed through.
function nameMatches(s, given) {
    const want = String(given || "").trim().toLowerCase();
    if (want.length < 2) return false;
    return String(s.name || "").toLowerCase().split(/\s+/).includes(want);
}

async function studentView(env, s) {
    const added = Number(await env.ORDERS_KV.get("FEEPAID:" + s.adm)) || 0;
    const paid = Number(s.paidBefore || 0) + added;
    return { adm: s.adm, name: s.name, grade: s.grade || "", term: s.term || TERM, fee: s.fee, paid, balance: Math.max(0, s.fee - paid) };
}

async function schoolReport(env) {
    const rows = [];
    let feesTotal = 0, givingTotal = 0;
    const byFund = {};
    FUNDS.forEach(f => { byFund[f] = 0; });
    for (const name of await listKeys(env, "ORDER:")) {
        const o = await env.ORDERS_KV.get(name, "json");
        if (!o || !o.kind || o.paymentStatus !== "PAID") continue;
        const receipt = (o.payment && o.payment.mpesaReceiptNumber) || "";
        if (o.kind === "fees") {
            feesTotal += o.total;
            rows.push({ date: o.updatedAt.slice(0, 10), by: o.customer.name, category: "School fees",
                detail: o.meta.adm + " " + o.meta.studentName, receipt, amount: o.total, at: o.updatedAt });
        } else if (o.kind === "giving") {
            givingTotal += o.total;
            byFund[o.meta.fund] = (byFund[o.meta.fund] || 0) + o.total;
            rows.push({ date: o.updatedAt.slice(0, 10), by: o.customer.name, category: "Giving",
                detail: o.meta.fund, receipt, amount: o.total, at: o.updatedAt });
        }
    }
    rows.sort((a, b) => (a.at < b.at ? 1 : -1));
    const outstanding = [];
    let owed = 0;
    for (const s of await allStudents(env)) {
        const v = await studentView(env, s);
        if (v.balance > 0) { outstanding.push(v); owed += v.balance; }
    }
    return { success: true, summary: { feesTotal, givingTotal, byFund, owed }, payments: rows, outstanding };
}

/* ---------- Owner dashboard ---------- */

async function adminSummary(env) {
    const orders = [];
    for (const name of await listKeys(env, "ORDER:")) {
        const o = await env.ORDERS_KV.get(name, "json");
        if (o) orders.push(o);
    }
    orders.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

    const counts = { paid: 0, pending: 0, failed: 0 };
    let revenue = 0;
    const byItem = {};
    const attendees = [];
    const rows = [];

    for (const o of orders) {
        const st = o.paymentStatus === "PAID" ? "paid" : o.paymentStatus === "FAILED" ? "failed" : "pending";
        counts[st]++;
        const receipt = (o.payment && o.payment.mpesaReceiptNumber) || "";
        const cust = o.customer || {};
        rows.push({
            id: o.id, date: String(o.createdAt || "").slice(0, 16).replace("T", " "),
            name: cust.name || "", phone: cust.phone || "", email: cust.email || "",
            kind: o.kind || "shop", items: (o.items || []).map(i => i.quantity + " x " + i.name).join(", "),
            receive: receiveText(o),
            total: o.total, status: st, receipt, extra: (o.extraPayments || []).length
        });
        if (st !== "paid") continue;
        revenue += Number(o.total) || 0;
        for (const it of (o.items || [])) {
            const b = byItem[it.id] || (byItem[it.id] = { name: it.name, qty: 0, revenue: 0 });
            b.qty += it.quantity;
            b.revenue += it.price * it.quantity;
            if (isTicketLine(it)) {
                attendees.push({ ticket: it.name, name: cust.name || "", phone: cust.phone || "", email: cust.email || "",
                    quantity: it.quantity, receipt, date: String(o.updatedAt || "").slice(0, 10),
                    ticketNo: (o.ticket && o.ticket.number) || "" });
            }
        }
    }

    const tickets = [];
    for (const [id, e] of Object.entries(await fullCatalogue(env))) {
        if (e.capacity === undefined) continue;
        const sold = (e.sold || 0) + (await seatCount(env, id)).sold;
        tickets.push({ id, name: e.name, price: e.price, capacity: e.capacity, sold, left: Math.max(0, e.capacity - sold) });
    }

    const refunds = [];
    for (const o of orders) for (const x of (o.extraPayments || [])) refunds.push({ orderId: o.id, name: (o.customer || {}).name || "", ...x });

    return {
        success: true, counts, revenue, total: orders.length, refunds,
        items: Object.entries(byItem).map(([id, v]) => ({ id, ...v })).sort((a, b) => b.revenue - a.revenue),
        tickets, attendees, orders: rows.slice(0, 300)
    };
}

/* ---------- M-Pesa helpers ---------- */

function mpesaBase(env) { return (env.MPESA_BASE_URL || "https://sandbox.safaricom.co.ke").replace(/\/+$/, ""); }

/* Calls Safaricom and never throws. data is null when the reply is not the data we expect,
   e.g. a web page from their firewall; status is 0 when there was no reply at all. */
async function askMpesa(step, address, options) {
    let status = 0, ok = false, text = "";
    try {
        const res = await fetch(address, options);
        status = res.status; ok = res.ok;
        text = await res.text();
        const data = JSON.parse(text);
        if (data && typeof data === "object") return { status, ok, text, data };
    } catch (error) { if (!text) text = String(error && error.message || error); }
    console.error("MPESA_UNREADABLE", step, "status " + status, text.slice(0, 500));
    return { status, ok: false, text, data: null };
}

// For sign-in and status checks only: these are safe to ask twice. Never use it for the payment prompt.
async function askMpesaTwice(step, address, options) {
    const first = await askMpesa(step, address, options);
    if (first.data) return first;
    await new Promise(r => setTimeout(r, 1000));
    return askMpesa(step, address, options);
}

async function getToken(env) {
    const res = await askMpesaTwice("sign-in", mpesaBase(env) + "/oauth/v1/generate?grant_type=client_credentials", {
        headers: { "Authorization": "Basic " + btoa(env.MPESA_CONSUMER_KEY + ":" + env.MPESA_CONSUMER_SECRET) }
    });
    const data = res.data || {};
    if (!res.ok || !data.access_token) { console.error("MPESA_TOKEN_ERROR", res.status, data.errorMessage || ""); return null; }
    return data.access_token;
}

async function queryMpesaStatus(checkoutRequestId, env) {
    try {
        const token = await getToken(env);
        if (!token) return { success: false, resultCode: null, resultDescription: "Could not obtain M-Pesa access token." };
        const timestamp = getTimestamp();
        const res = await askMpesaTwice("status check", mpesaBase(env) + "/mpesa/stkpushquery/v1/query", {
            method: "POST",
            headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
            body: JSON.stringify({
                BusinessShortCode: env.MPESA_SHORTCODE,
                Password: btoa(env.MPESA_SHORTCODE + env.MPESA_PASSKEY + timestamp),
                Timestamp: timestamp, CheckoutRequestID: checkoutRequestId
            })
        });
        const data = res.data;
        if (!data) return { success: false, resultCode: null, resultDescription: `Safaricom did not send a proper reply (status ${res.status || "none"}).` };
        if (!res.ok) return { success: false, resultCode: null, resultDescription: data?.errorMessage || "M-Pesa status query failed." };
        const code = data?.ResultCode !== undefined && data?.ResultCode !== null ? Number(data.ResultCode) : null;
        return { success: true, resultCode: code, resultDescription: data?.ResultDesc || "" };
    } catch (error) {
        console.error("MPESA_QUERY_ERROR", error);
        return { success: false, resultCode: null, resultDescription: error.message };
    }
}

/* ---------- Small helpers ---------- */

/* ---------- Attempt limits: a counter per device and minute, kept in KV for 2 minutes ---------- */
function limitKey(bucket, ip) {
    return "RATE:" + bucket + ":" + (ip || "unknown") + ":" + Math.floor(Date.now() / 60000);
}
async function overLimit(env, bucket, ip, max) {
    return (Number(await env.ORDERS_KV.get(limitKey(bucket, ip))) || 0) >= max;
}
async function countAttempt(env, bucket, ip) {
    const key = limitKey(bucket, ip);
    const n = Number(await env.ORDERS_KV.get(key)) || 0;
    await env.ORDERS_KV.put(key, String(n + 1), { expirationTtl: 120 });
    return n + 1;
}

function isAdmin(request, env) {
    if (!env.ADMIN_TOKEN) return false;
    return (request.headers.get("Authorization") || "") === "Bearer " + env.ADMIN_TOKEN;
}

function corsFor(env, request) {
    const allowed = env.ALLOWED_ORIGIN || "*";
    const origin = request.headers.get("Origin") || "";
    const list = allowed.split(",").map(s => s.trim());
    const value = allowed === "*" ? "*" : (list.includes(origin) ? origin : list[0]);
    return {
        "Access-Control-Allow-Origin": value,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Vary": "Origin"
    };
}

function jsonResponse(data, status, cors) {
    return new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

function randomHex(bytes) {
    return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, "0")).join("");
}

function normalizePhoneNumber(phone) {
    let v = String(phone || "").replace(/\D/g, "");
    if (v.startsWith("0") && v.length === 10) v = "254" + v.slice(1);
    if ((v.startsWith("7") || v.startsWith("1")) && v.length === 9) v = "254" + v;
    return v;
}

function getTimestamp() {
    const n = new Date(), p = (x) => String(x).padStart(2, "0");
    return String(n.getUTCFullYear()) + p(n.getUTCMonth() + 1) + p(n.getUTCDate()) + p(n.getUTCHours()) + p(n.getUTCMinutes()) + p(n.getUTCSeconds());
}

async function notifyOwnerEmail(env, subject, message) {
    if (!env.RESEND_API_KEY || !env.OWNER_EMAIL) { console.warn("RESEND_NOT_CONFIGURED"); return; }
    try {
        await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Authorization": "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({ from: "PriorityFixa <onboarding@resend.dev>", to: [env.OWNER_EMAIL], subject, text: message })
        });
    } catch (error) { console.error("RESEND_ERROR", error.message); }
}


/* ---------- Event tickets ---------- */

async function findTicket(env, q) {
    q = String(q || "").trim();
    if (!q) return null;
    // Accept a ticket number (TKT-ABC123), the code, or a pasted/scanned ticket link.
    const m = q.match(/[a-f0-9]{32}/);
    let code = m ? m[0] : null;
    if (!code) {
        let num = q.toUpperCase().replace(/\s+/g, "");
        if (!num.startsWith("TKT-")) num = "TKT-" + num.replace(/^TKT/, "");
        code = await env.ORDERS_KV.get("TICKETNO:" + num);
    }
    return code ? await env.ORDERS_KV.get("TICKET:" + code, "json") : null;
}

function ticketView(t) {
    return { number: t.number, name: t.name, phone: t.phone, items: t.items, quantity: t.quantity,
             admitted: t.admitted || 0, left: t.quantity - (t.admitted || 0), checkins: t.checkins || [], orderId: t.orderId };
}

function esc(v) {
    return String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function ticketPage(t, link) {
    const head = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${t ? "Ticket " + esc(t.number) : "Ticket not found"}</title><style>
body{margin:0;background:#f3f5f6;color:#1a1f24;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.card{max-width:420px;margin:24px auto;background:#fff;border:1px solid #dce1e5;border-radius:12px;overflow:hidden}
.top{background:#1f4e5f;color:#fff;padding:18px 20px}.top small{opacity:.8;display:block}.top strong{font-size:22px;letter-spacing:.04em}
.body{padding:20px}.row{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid #eef1f3}
.row span{color:#5b646d}#qr{display:flex;justify-content:center;margin:18px 0 6px}#qr svg{width:220px;height:220px}
.status{margin-top:14px;padding:10px 12px;border-radius:8px;text-align:center;font-weight:600}
.ok{background:#e6f2ea;color:#2f7d4f}.used{background:#f8e7e4;color:#b5483b}.hint{font-size:13px;color:#5b646d;text-align:center}
@media print{body{background:#fff}.card{border:0}}</style></head><body>`;
    if (!t) return new Response(head + `<div class="card"><div class="body"><h1>Ticket not found</h1>
<p>Check the link in your email, or contact the organiser with your M-Pesa receipt.</p></div></div></body></html>`,
        { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });

    const left = t.quantity - (t.admitted || 0);
    const items = t.items.map(i => `<div class="row"><span>${esc(i.name)}</span><b>${i.quantity} ${i.quantity === 1 ? "person" : "people"}</b></div>`).join("");
    const status = left <= 0 ? `<div class="status used">Used: all ${t.quantity} admitted</div>`
        : t.admitted ? `<div class="status ok">Valid: ${left} of ${t.quantity} not yet admitted</div>`
        : `<div class="status ok">Valid for ${t.quantity} ${t.quantity === 1 ? "person" : "people"}</div>`;
    const html = head + `<div class="card"><div class="top"><small>Event ticket</small><strong>${esc(t.number)}</strong></div>
<div class="body"><div class="row"><span>Name</span><b>${esc(t.name)}</b></div>${items}
${t.receipt ? `<div class="row"><span>M-Pesa receipt</span><b>${esc(t.receipt)}</b></div>` : ""}
<div id="qr" aria-label="QR code for this ticket"></div>
<p class="hint">Show this at the entrance. The organiser will scan the code or type ${esc(t.number)}.</p>
${status}</div></div>
<script src="https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js" integrity="sha384-8FWZA6BGMXhsfO+BLtrJK0We6gg5o1JyO8xQm6peWDEUs17ACA5ziE/NIAkl9z2k" crossorigin="anonymous"></script>
<script>try{var q=qrcode(0,"M");q.addData(${JSON.stringify(link)});q.make();document.getElementById("qr").innerHTML=q.createSvgTag({cellSize:5,margin:2,scalable:true});}catch(e){document.getElementById("qr").textContent=${JSON.stringify(t.number)};}</script>
</body></html>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

async function sendTicketEmail(env, t, link) {
    if (!t.email) return;
    if (!env.BREVO_API_KEY || !env.TICKET_FROM_EMAIL) { console.warn("TICKET_EMAIL_NOT_CONFIGURED", t.number); return false; }
    const lines = t.items.map(i => `${i.quantity} x ${i.name}`).join("<br>");
    const text = `Hi ${t.name},\n\nThank you for your payment. Your ticket number is ${t.number}.\n\n` +
        t.items.map(i => `${i.quantity} x ${i.name}`).join("\n") +
        `\n\nOpen your ticket here and show it at the entrance:\n${link}\n\nKeep this email.`;
    const html = `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1a1f24">
<p>Hi ${esc(t.name)},</p><p>Thank you for your payment. Your ticket number is <b>${esc(t.number)}</b>.</p>
<p>${lines.split("<br>").map(esc).join("<br>")}</p>
<p><a href="${esc(link)}" style="display:inline-block;padding:12px 20px;background:#1f4e5f;color:#fff;border-radius:6px;text-decoration:none">Open your ticket</a></p>
<p style="color:#5b646d;font-size:14px">Show the ticket at the entrance. If the button doesn't work, open this link:<br>${esc(link)}</p></div>`;
    return await brevoSend(env, env.TICKET_FROM_NAME || "PriorityFixa Events", t.email, t.name, `Your ticket ${t.number}`, html, text);
}

async function brevoSend(env, fromName, to, toName, subject, html, text) {
    try {
        const res = await fetch("https://api.brevo.com/v3/smtp/email", {
            method: "POST",
            headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify({
                sender: { name: fromName, email: env.TICKET_FROM_EMAIL },
                to: [{ email: to, name: toName || to }],
                subject, htmlContent: html, textContent: text
            })
        });
        if (!res.ok) { console.error("EMAIL_ERROR", res.status, await res.text()); return false; }
        return true;
    } catch (error) { console.error("EMAIL_ERROR", error.message); return false; }
}

function cleanEmail(v) {
    const e = String(v || "").trim().slice(0, 120);
    if (!e) return "";
    return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(e) ? e : false;
}

/* ---------- Fees and giving receipts ---------- */

async function sendReceiptEmail(env, order, payment, d) {
    const to = order.customer.email;
    if (!env.BREVO_API_KEY || !env.TICKET_FROM_EMAIL) { console.warn("RECEIPT_EMAIL_NOT_CONFIGURED", order.id); return false; }
    const amount = Math.round(Number(d.paidAmount ?? payment.amount ?? order.total));
    const kesFmt = n => "KES " + Number(n).toLocaleString("en-KE");
    const when = new Date().toLocaleString("en-KE", { timeZone: "Africa/Nairobi", dateStyle: "medium", timeStyle: "short" });
    const rows = [["Paid by", order.customer.name]];
    let subject, intro;
    if (order.kind === "fees") {
        const st = await getStudent(env, order.meta?.adm);
        const view = st ? await studentView(env, st) : null;
        rows.push(["Student", (order.meta?.studentName || view?.name || "") + " (" + (order.meta?.adm || "") + ")"]);
        if (view?.term) rows.push(["Term", view.term]);
        rows.push(["Amount paid", kesFmt(amount)]);
        if (view) rows.push(["Balance now", view.balance > 0 ? kesFmt(view.balance) : "Fully paid"]);
        subject = "School fees receipt " + (d.receipt || order.id);
        intro = "Thank you. We have received your school fees payment.";
    } else {
        rows.push(["Fund", order.meta?.fund || ""]);
        rows.push(["Amount", kesFmt(amount)]);
        subject = "Thank you for your giving " + (d.receipt || "");
        intro = "Thank you for your gift. It has been received and recorded under " + (order.meta?.fund || "the fund") + ".";
    }
    rows.push(["M-Pesa receipt", d.receipt || payment.mpesaReceiptNumber || "Pending from M-Pesa"]);
    rows.push(["Date", when]);
    rows.push(["Reference", order.id]);
    const text = `Hi ${order.customer.name},\n\n${intro}\n\n` + rows.map(r => r[0] + ": " + r[1]).join("\n") + "\n\nKeep this email as your receipt.";
    const html = `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1a1f24">
<p>Hi ${esc(order.customer.name)},</p><p>${esc(intro)}</p>
<table style="border-collapse:collapse;font-size:15px">${rows.map(r =>
        `<tr><td style="padding:6px 16px 6px 0;color:#5b646d">${esc(r[0])}</td><td style="padding:6px 0"><b>${esc(r[1])}</b></td></tr>`).join("")}</table>
<p style="color:#5b646d;font-size:14px">Keep this email as your receipt.</p></div>`;
    return await brevoSend(env, env.RECEIPT_FROM_NAME || env.TICKET_FROM_NAME || "PriorityFixa", to, order.customer.name, subject.trim(), html, text);
}
