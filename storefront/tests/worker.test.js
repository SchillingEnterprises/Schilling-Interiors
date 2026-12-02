import test from "node:test";
import assert from "node:assert/strict";
import { catalogPublishingEnabled, checkoutConfigured, constantTimeEqual, parseShippingCountries, linkStripeSession, publicOrderStatus, refundIdempotencyKey, refundPaymentIntentFromSession, reserveOrderInventory, safeAddressField, shippingAddressFromSession, validPaidCheckoutSession, validateFulfillmentUpdate, canFulfillOrder, validateProduct, verifyStripeSignature, stripeCheckoutSessionExpiresAt } from "../src/worker.js";
import { createHmac, randomUUID } from "node:crypto";

function oversizedStreamingRequest(url, { chunkBytes, chunkCount, headers = {} }) {
  let produced = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (produced >= chunkCount) {
        controller.close();
        return;
      }
      produced += 1;
      controller.enqueue(new Uint8Array(chunkBytes));
    },
    cancel() {
      cancelled = true;
    }
  });
  const request = new Request(url, {
    method: "POST",
    headers,
    body,
    duplex: "half"
  });
  return {
    request,
    wasCancelled: () => cancelled,
    chunksProduced: () => produced
  };
}

test("admin token comparison checks full strings and rejects mismatches", () => {
  assert.equal(constantTimeEqual("a".repeat(40), "a".repeat(40)), true);
  assert.equal(constantTimeEqual("a".repeat(40), "a".repeat(39) + "b"), false);
  assert.equal(constantTimeEqual("secret", ""), false);
});

test("product validation rejects unsafe URLs, invalid prices, and unknown collections", () => {
  const good = { name: "Ceramic Bowl", slug: "ceramic-bowl", description: "Hand finished ceramic bowl.", collection: "objects", imageUrl: "https://images.example.com/bowl.jpg", priceCents: 4500, inventoryQuantity: 4, shippingRequired: true, active: true };
  assert.equal(validateProduct(good).priceCents, 4500);
  assert.throws(() => validateProduct({ ...good, imageUrl: "http://images.example.com/bowl.jpg" }), /HTTPS/);
  assert.throws(() => validateProduct({ ...good, priceCents: 1 }), /Price/);
  assert.throws(() => validateProduct({ ...good, collection: "not-a-collection" }), /collection/);
  assert.throws(() => validateProduct({ ...good, slug: "Capital Letters" }), /slug/);
});

test("store checkout stays disabled until all operational gates are confirmed", () => {
  const base = {
    STORE_CHECKOUT_ENABLED: "true", STRIPE_SECRET_KEY: "sk_test_key", STRIPE_WEBHOOK_SECRET: "whsec_key",
    TURNSTILE_SECRET_KEY: "captcha-secret", TURNSTILE_SITE_KEY: "site-key", ADMIN_API_TOKEN: "x".repeat(40),
    PUBLIC_STORE_URL: "https://shop.example.com", STORE_RELEASE_APPROVED: "true", STORE_POLICIES_CONFIRMED: "true", TAX_CONFIGURATION_CONFIRMED: "true",
    STORE_RETURNS_PRIVACY_POLICIES_CONFIRMED: "true", STORE_SHIPPING_FULFILLMENT_CONFIRMED: "true",
    STORE_BACKUP_RESTORE_VERIFIED: "true", STORE_END_TO_END_ACCEPTANCE_CONFIRMED: "true"
  };
  assert.equal(catalogPublishingEnabled(base), true);
  assert.equal(checkoutConfigured(base), true);
  assert.equal(catalogPublishingEnabled({ ...base, STORE_RELEASE_APPROVED: "false" }), false);
  assert.equal(checkoutConfigured({ ...base, STORE_RELEASE_APPROVED: "false" }), false);
  assert.equal(checkoutConfigured({ ...base, STORE_CHECKOUT_ENABLED: "false" }), false);
  assert.equal(checkoutConfigured({ ...base, STORE_POLICIES_CONFIRMED: "false" }), false);
  assert.equal(checkoutConfigured({ ...base, ADMIN_API_TOKEN: "short" }), false);
  assert.equal(checkoutConfigured({ ...base, PUBLIC_STORE_URL: "javascript:alert(1)" }), false);
  const requiredGates = [
    "STORE_RELEASE_APPROVED",
    "STORE_POLICIES_CONFIRMED",
    "TAX_CONFIGURATION_CONFIRMED",
    "STORE_RETURNS_PRIVACY_POLICIES_CONFIRMED",
    "STORE_SHIPPING_FULFILLMENT_CONFIRMED",
    "STORE_BACKUP_RESTORE_VERIFIED",
    "STORE_END_TO_END_ACCEPTANCE_CONFIRMED"
  ];
  for (const key of requiredGates) {
    assert.equal(catalogPublishingEnabled({ ...base, [key]: "false" }), false, `${key} must block catalog publication`);
    assert.equal(checkoutConfigured({ ...base, [key]: "false" }), false, `${key} must block checkout`);
    const missing = { ...base };
    delete missing[key];
    assert.equal(catalogPublishingEnabled(missing), false, `${key} must be explicitly confirmed`);
    assert.equal(checkoutConfigured(missing), false, `${key} must be explicitly confirmed`);
  }
  assert.equal(checkoutConfigured({ ...base, STRIPE_SECRET_KEY: "sk_live_example" }), false);
});

test("paid Stripe sessions must match order identity, currency, subtotal, and total", () => {
  const order = { id: "order-1", currency: "usd", subtotal_cents: 5000 };
  const session = {
    id: "cs_test_abc123",
    mode: "payment",
    payment_status: "paid",
    currency: "usd",
    amount_subtotal: 5000,
    amount_total: 5500,
    metadata: { order_id: "order-1" },
    client_reference_id: "order-1"
  };
  assert.equal(validPaidCheckoutSession(session, order), true);
  assert.equal(validPaidCheckoutSession({ ...session, id: "cs_live_abc123" }, order), false);
  assert.equal(validPaidCheckoutSession({ ...session, currency: "eur" }, order), false);
  assert.equal(validPaidCheckoutSession({ ...session, amount_subtotal: 4900 }, order), false);
  assert.equal(validPaidCheckoutSession({ ...session, amount_total: 4800 }, order), false);
  assert.equal(validPaidCheckoutSession({ ...session, client_reference_id: "another-order" }, order), false);
  assert.equal(validPaidCheckoutSession({ ...session, metadata: { order_id: "another-order" } }, order), false);
  assert.equal(validPaidCheckoutSession({ ...session, mode: "subscription" }, order), false);
  assert.equal(validPaidCheckoutSession({ ...session, payment_status: "unpaid" }, order), false);
});

test("Stripe signature accepts only valid recent signatures", async () => {
  const payload = JSON.stringify({ id: randomUUID() }); const secret = "whsec_example_for_tests";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret).update(timestamp + "." + payload).digest("hex");
  assert.equal(await verifyStripeSignature(payload, "t=" + timestamp + ",v1=" + signature, secret), true);
  assert.equal(await verifyStripeSignature(payload, "t=" + timestamp + ",v1=invalid,v1=" + signature, secret), true);
  assert.equal(await verifyStripeSignature(payload, "t=" + timestamp + ",v1=bad", secret), false);
  assert.equal(await verifyStripeSignature(payload, "t=1,v1=" + signature, secret), false);
});


test("Stripe session linking remains valid when a paid webhook wins the race", async () => {
  let sql = "";
  let status = "paid";
  const db = {
    prepare(statement) {
      sql = statement;
      return {
        bind(sessionId, orderId) {
          assert.equal(sessionId, "cs_test_abc123");
          assert.equal(orderId, "order-1");
          return { run: async () => ({ meta: { changes: status === "pending" || status === "paid" ? 1 : 0 } }) };
        }
      };
    }
  };
  assert.equal(await linkStripeSession(db, "cs_test_abc123", "order-1"), true);
  assert.match(sql, /status IN \('pending', 'paid'\)/);
  status = "expired";
  assert.equal(await linkStripeSession(db, "cs_test_abc123", "order-1"), false);
});


test("public config reports checkout disabled when production gates are absent", async () => {
  const response = await (await import("../src/worker.js")).default.fetch(
    new Request("https://shop.example.com/api/config"),
    {}
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).checkoutEnabled, false);
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("live Stripe Checkout sessions are rejected by the order-status route", async () => {
  const response = await (await import("../src/worker.js")).default.fetch(
    new Request("https://shop.example.com/api/order-status?session_id=cs_live_abc123"),
    {}
  );
  assert.equal(response.status, 400);
});

test("checkout rejects oversized declared Content-Length before reading the request stream", async () => {
  const worker = (await import("../src/worker.js")).default;
  const stream = oversizedStreamingRequest("https://shop.example.com/api/checkout", {
    chunkBytes: 1,
    chunkCount: 5,
    headers: {
      "content-type": "application/json",
      "content-length": "20000"
    }
  });

  const response = await worker.fetch(stream.request, {
    STORE_CHECKOUT_ENABLED: "true",
    STORE_RELEASE_APPROVED: "true",
    STORE_POLICIES_CONFIRMED: "true",
    TAX_CONFIGURATION_CONFIRMED: "true",
    STORE_RETURNS_PRIVACY_POLICIES_CONFIRMED: "true",
    STORE_SHIPPING_FULFILLMENT_CONFIRMED: "true",
    STORE_BACKUP_RESTORE_VERIFIED: "true",
    STORE_END_TO_END_ACCEPTANCE_CONFIRMED: "true",
    STRIPE_SECRET_KEY: "sk_test_example",
    STRIPE_WEBHOOK_SECRET: "whsec_example",
    TURNSTILE_SECRET_KEY: "turnstile-secret",
    TURNSTILE_SITE_KEY: "turnstile-site",
    ADMIN_API_TOKEN: "x".repeat(40),
    PUBLIC_STORE_URL: "https://shop.example.com",
    DB: {
      prepare() { throw new Error("Database must not be accessed for a declared oversized request."); }
    }
  });

  assert.equal(response.status, 413);
  assert.equal((await response.json()).error, "Request body is too large.");
  assert.ok(
    stream.chunksProduced() <= 1,
    "the Worker should reject before draining the body (Request construction may prebuffer one chunk)"
  );
});

test("checkout streams and cancels oversized JSON bodies without Content-Length", async () => {
  const worker = (await import("../src/worker.js")).default;
  const stream = oversizedStreamingRequest("https://shop.example.com/api/checkout", {
    chunkBytes: 10_000,
    chunkCount: 5,
    headers: { "content-type": "application/json" }
  });
  assert.equal(stream.request.headers.get("content-length"), null);

  const response = await worker.fetch(stream.request, {
    STORE_CHECKOUT_ENABLED: "true",
    STORE_RELEASE_APPROVED: "true",
    STORE_POLICIES_CONFIRMED: "true",
    TAX_CONFIGURATION_CONFIRMED: "true",
    STORE_RETURNS_PRIVACY_POLICIES_CONFIRMED: "true",
    STORE_SHIPPING_FULFILLMENT_CONFIRMED: "true",
    STORE_BACKUP_RESTORE_VERIFIED: "true",
    STORE_END_TO_END_ACCEPTANCE_CONFIRMED: "true",
    STRIPE_SECRET_KEY: "sk_test_example",
    STRIPE_WEBHOOK_SECRET: "whsec_example",
    TURNSTILE_SECRET_KEY: "turnstile-secret",
    TURNSTILE_SITE_KEY: "turnstile-site",
    ADMIN_API_TOKEN: "x".repeat(40),
    PUBLIC_STORE_URL: "https://shop.example.com",
    DB: {
      prepare() { throw new Error("Database must not be accessed for an oversized request."); }
    }
  });

  assert.equal(response.status, 413);
  assert.equal((await response.json()).error, "Request body is too large.");
  assert.equal(stream.wasCancelled(), true);
  assert.ok(stream.chunksProduced() < 5, "the body reader should stop before consuming the whole stream");
});

test("Stripe webhook streams and cancels oversized payloads before signature or database work", async () => {
  const worker = (await import("../src/worker.js")).default;
  const stream = oversizedStreamingRequest("https://shop.example.com/api/stripe/webhook", {
    chunkBytes: 65_536,
    chunkCount: 8,
    headers: { "stripe-signature": "invalid" }
  });
  assert.equal(stream.request.headers.get("content-length"), null);
  let databaseTouched = false;

  const response = await worker.fetch(stream.request, {
    STRIPE_WEBHOOK_SECRET: "whsec_example",
    DB: {
      prepare() { databaseTouched = true; throw new Error("Database must not be accessed."); },
      batch() { databaseTouched = true; throw new Error("Database must not be accessed."); }
    }
  });

  assert.equal(response.status, 413);
  assert.equal(await response.text(), "Payload too large");
  assert.equal(stream.wasCancelled(), true);
  assert.ok(stream.chunksProduced() < 8, "the webhook reader should stop before consuming the whole stream");
  assert.equal(databaseTouched, false);
});

test("checkout fails closed before reading a request or contacting payment services", async () => {
  const response = await (await import("../src/worker.js")).default.fetch(
    new Request("https://shop.example.com/api/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: [] })
    }),
    {}
  );
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /not activated/i);
});

test("admin routes reject missing credentials before database access", async () => {
  const response = await (await import("../src/worker.js")).default.fetch(
    new Request("https://shop.example.com/api/admin/orders"),
    {}
  );
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "Unauthorized.");
});

test("Stripe webhook rejects unsigned requests before database access", async () => {
  const response = await (await import("../src/worker.js")).default.fetch(
    new Request("https://shop.example.com/api/stripe/webhook", { method: "POST", body: "{}" }),
    {}
  );
  assert.equal(response.status, 400);
  assert.equal(await response.text(), "Invalid signature");
});


test("Stripe webhook rejects live-mode sessions before database access", async () => {
  const secret = "whsec_test_mode";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const payload = JSON.stringify({
    id: "evt_live_mode",
    type: "checkout.session.expired",
    data: { object: { id: "cs_live_abc123", metadata: { order_id: "order-1" }, client_reference_id: "order-1" } }
  });
  const signature = createHmac("sha256", secret).update(timestamp + "." + payload).digest("hex");
  let databaseTouched = false;
  const response = await (await import("../src/worker.js")).default.fetch(
    new Request("https://shop.example.com/api/stripe/webhook", {
      method: "POST",
      headers: { "stripe-signature": "t=" + timestamp + ",v1=" + signature },
      body: payload
    }),
    {
      STRIPE_WEBHOOK_SECRET: secret,
      DB: {
        prepare() { databaseTouched = true; throw new Error("Database must not be accessed."); },
        batch() { databaseTouched = true; throw new Error("Database must not be accessed."); }
      }
    }
  );
  assert.equal(response.status, 400);
  assert.equal(await response.text(), "Only test-mode Stripe Checkout Sessions are accepted");
  assert.equal(databaseTouched, false);
});

test("Stripe webhook replay does not pay an order or release inventory twice", async () => {
  const secret = "whsec_replay_regression_test";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const event = {
    id: "evt_replay_regression",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_replay123",
        mode: "payment",
        payment_status: "paid",
        currency: "usd",
        amount_subtotal: 5000,
        amount_total: 5500,
        metadata: { order_id: "order-replay-1" },
        client_reference_id: "order-replay-1"
      }
    }
  };
  const payload = JSON.stringify(event);
  const signature = createHmac("sha256", secret).update(timestamp + "." + payload).digest("hex");
  const state = {
    order: {
      id: "order-replay-1",
      stripe_session_id: "cs_test_replay123",
      subtotal_cents: 5000,
      currency: "usd",
      status: "pending"
    },
    inventoryReserved: true,
    events: new Map(),
    paidTransitions: 0,
    inventoryReleases: 0
  };

  const db = {
    prepare(sql) {
      return {
        sql,
        bind(...args) {
          return {
            sql,
            args,
            first: async () => state.order
          };
        }
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) {
        const [first, second, third, fourth, fifth, sixth] = statement.args;
        if (statement.sql.startsWith("INSERT OR IGNORE INTO stripe_events")) {
          if (state.events.has(first)) {
            results.push({ meta: { changes: 0 } });
          } else {
            state.events.set(first, { type: second, processed: false });
            results.push({ meta: { changes: 1 } });
          }
        } else if (statement.sql.startsWith("UPDATE orders SET status = 'paid'")) {
          const stripeEvent = state.events.get(sixth);
          const eligible = stripeEvent
            && !stripeEvent.processed
            && state.order.id === second
            && state.order.currency === third
            && state.order.subtotal_cents === fourth
            && state.order.stripe_session_id === fifth
            && state.order.status === "pending";
          if (eligible) {
            state.order.status = "paid";
            state.order.amount_total_cents = first;
            state.paidTransitions += 1;
            results.push({ meta: { changes: 1 } });
          } else {
            results.push({ meta: { changes: 0 } });
          }
        } else if (statement.sql.startsWith("UPDATE order_items SET inventory_reserved = 0")) {
          const stripeEvent = state.events.get(third);
          if (stripeEvent && !stripeEvent.processed && state.order.status === "paid" && state.inventoryReserved) {
            state.inventoryReserved = false;
            state.inventoryReleases += 1;
            results.push({ meta: { changes: 1 } });
          } else {
            results.push({ meta: { changes: 0 } });
          }
        } else if (statement.sql.startsWith("UPDATE stripe_events SET processed_at")) {
          const stripeEvent = state.events.get(first);
          if (stripeEvent && !stripeEvent.processed) {
            stripeEvent.processed = true;
            results.push({ meta: { changes: 1 } });
          } else {
            results.push({ meta: { changes: 0 } });
          }
        } else {
          throw new Error("Unexpected SQL statement in webhook replay test: " + statement.sql);
        }
      }
      return results;
    }
  };

  const worker = (await import("../src/worker.js")).default;
  async function sendEvent() {
    return worker.fetch(
      new Request("https://shop.example.com/api/stripe/webhook", {
        method: "POST",
        headers: { "stripe-signature": "t=" + timestamp + ",v1=" + signature },
        body: payload
      }),
      { STRIPE_WEBHOOK_SECRET: secret, DB: db }
    );
  }

  const first = await sendEvent();
  assert.equal(first.status, 200);
  assert.equal(await first.text(), "ok");
  assert.equal(state.order.status, "paid");
  assert.equal(state.order.amount_total_cents, 5500);
  assert.equal(state.inventoryReserved, false);
  assert.equal(state.paidTransitions, 1);
  assert.equal(state.inventoryReleases, 1);
  assert.equal(state.events.size, 1);
  assert.equal(state.events.get(event.id).processed, true);

  const replay = await sendEvent();
  assert.equal(replay.status, 200);
  assert.equal(await replay.text(), "ok");
  assert.equal(state.order.status, "paid");
  assert.equal(state.paidTransitions, 1);
  assert.equal(state.inventoryReleases, 1);
  assert.equal(state.events.size, 1);
  assert.equal(state.events.get(event.id).processed, true);
});

test("inventory reservation batches order creation and every item in one transaction", async () => {
  const batches = [];
  const db = {
    prepare(sql) {
      return {
        sql,
        bind(...args) { return { sql, args }; }
      };
    },
    batch: async (statements) => {
      batches.push(statements);
      return statements.map(() => ({ meta: { changes: 1 } }));
    }
  };
  const order = { sql: "INSERT INTO orders", bind: () => ({ sql: "INSERT INTO orders" }) };
  const items = [{ id: "product-1", quantity: 1 }, { id: "product-2", quantity: 2 }];
  const products = new Map(items.map((item) => [item.id, { priceCents: 2500 }]));
  assert.equal(await reserveOrderInventory(db, order, "order-atomic", items, products), true);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 3);
  assert.match(batches[0][1].sql, /INSERT INTO order_items/);
  assert.match(batches[0][2].sql, /INSERT INTO order_items/);
  assert.equal(batches[0][1].args[0], "order-atomic");
});

test("inventory reservation reports a failed order or item statement", async () => {
  const db = {
    prepare(sql) { return { sql, bind: (...args) => ({ sql, args }) }; },
    batch: async (statements) => statements.map((statement, index) => ({ meta: { changes: index === 1 ? 0 : 1 } }))
  };
  const items = [{ id: "product-1", quantity: 1 }];
  const products = new Map([["product-1", { priceCents: 2500 }]]);
  const order = { sql: "INSERT INTO orders" };
  assert.equal(await reserveOrderInventory(db, order, "order-incomplete", items, products), false);
});

test("inventory reservation propagates transaction aborts without partial compensation writes", async () => {
  const error = new Error("insufficient inventory");
  let batchCalls = 0;
  const db = {
    prepare(sql) { return { sql, bind: (...args) => ({ sql, args }) }; },
    batch: async () => { batchCalls += 1; throw error; },
    prepareCalls: []
  };
  const items = [{ id: "product-1", quantity: 1 }];
  const products = new Map([["product-1", { priceCents: 2500 }]]);
  await assert.rejects(() => reserveOrderInventory(db, { sql: "INSERT INTO orders" }, "order-abort", items, products), error);
  assert.equal(batchCalls, 1);
});

test("admin product API rejects JSON primitives and arrays as invalid bodies", async () => {
  const token = "x".repeat(40);
  for (const body of ["null", "[]", "\"not-an-object\""]) {
    const response = await (await import("../src/worker.js")).default.fetch(
      new Request("https://shop.example.com/api/admin/products", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body
      }),
      { ADMIN_API_TOKEN: token }
    );
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "Request body must be a JSON object.");
  }
});


test("fulfillment updates require safe HTTPS tracking and supported states", () => {
  assert.deepEqual(validateFulfillmentUpdate({ fulfillmentStatus: "processing" }), {
    fulfillmentStatus: "processing", trackingCarrier: "", trackingNumber: "", trackingUrl: ""
  });
  assert.deepEqual(validateFulfillmentUpdate({
    fulfillmentStatus: "shipped", trackingCarrier: "UPS", trackingNumber: "1Z123",
    trackingUrl: "https://www.ups.com/track?loc=1Z123"
  }), {
    fulfillmentStatus: "shipped", trackingCarrier: "UPS", trackingNumber: "1Z123",
    trackingUrl: "https://www.ups.com/track?loc=1Z123"
  });
  assert.throws(() => validateFulfillmentUpdate({ fulfillmentStatus: "shipped" }), /required before marking/);
  assert.throws(() => validateFulfillmentUpdate({ fulfillmentStatus: "shipped", trackingCarrier: "UPS", trackingNumber: "1Z123", trackingUrl: "http://unsafe.example/track" }), /HTTPS/);
  assert.throws(() => validateFulfillmentUpdate({ fulfillmentStatus: "refunded" }), /valid fulfillment status/);
});


test("shipping destination allowlists require explicit valid country codes", () => {
  assert.deepEqual(parseShippingCountries("US"), ["US"]);
  assert.deepEqual(parseShippingCountries("us, ca"), ["US", "CA"]);
  assert.deepEqual(parseShippingCountries("US,US,CA"), ["US", "CA"]);
  assert.deepEqual(parseShippingCountries("US,CA,GB,AU,DE"), ["US", "CA", "GB", "AU", "DE"]);
  assert.equal(parseShippingCountries(undefined), null);
  assert.equal(parseShippingCountries(""), null);
  assert.equal(parseShippingCountries("US,"), null);
  assert.equal(parseShippingCountries("USA"), null);
  assert.equal(parseShippingCountries("ZZ"), null);
  assert.equal(parseShippingCountries("UK"), null);
  assert.equal(parseShippingCountries("AS"), null);
  assert.equal(parseShippingCountries("US,CC"), null);
  assert.equal(parseShippingCountries("US,CA,GB,AU,DE,FR"), null);
});

test("shipping address extraction requires the matching paid test checkout session", () => {
  const session = {
    id: "cs_test_shipping123",
    mode: "payment",
    payment_status: "paid",
    metadata: { order_id: "order-1" },
    client_reference_id: "order-1",
    shipping_details: {
      name: "Test Customer",
      address: { line1: "123 Test Street", line2: "Suite 4", city: "Louisville", state: "KY", postal_code: "40202", country: "US" }
    },
    customer_details: { email: "must-not-be-returned@example.test" }
  };
  assert.deepEqual(shippingAddressFromSession(session, "order-1", "cs_test_shipping123"), {
    name: "Test Customer", line1: "123 Test Street", line2: "Suite 4", city: "Louisville",
    state: "KY", postalCode: "40202", country: "US"
  });
  assert.equal(shippingAddressFromSession({ ...session, id: "cs_test_other" }, "order-1", "cs_test_shipping123"), null);
  assert.equal(shippingAddressFromSession({ ...session, id: "cs_live_shipping123" }, "order-1", "cs_live_shipping123"), null);
  assert.equal(shippingAddressFromSession({ ...session, payment_status: "unpaid" }, "order-1", "cs_test_shipping123"), null);
  assert.equal(shippingAddressFromSession({ ...session, mode: "subscription" }, "order-1", "cs_test_shipping123"), null);
  assert.equal(shippingAddressFromSession({ ...session, metadata: { order_id: "other" } }, "order-1", "cs_test_shipping123"), null);
  assert.equal(shippingAddressFromSession({ ...session, shipping_details: null }, "order-1", "cs_test_shipping123"), null);
  assert.equal(safeAddressField("x".repeat(250)).length, 200);
});


test("refunds require the matching paid test-mode Checkout Session and payment intent", () => {
  const session = {
    id: "cs_test_refund123",
    mode: "payment",
    payment_status: "paid",
    metadata: { order_id: "order-1" },
    client_reference_id: "order-1",
    payment_intent: "pi_test123"
  };
  assert.equal(refundPaymentIntentFromSession(session, "order-1", "cs_test_refund123"), "pi_test123");
  assert.equal(refundPaymentIntentFromSession({ ...session, id: "cs_live_refund123" }, "order-1", "cs_live_refund123"), "");
  assert.equal(refundPaymentIntentFromSession({ ...session, metadata: { order_id: "other" } }, "order-1", "cs_test_refund123"), "");
  assert.equal(refundPaymentIntentFromSession({ ...session, payment_status: "unpaid" }, "order-1", "cs_test_refund123"), "");
  assert.equal(refundPaymentIntentFromSession({ ...session, payment_intent: "not-a-payment-intent" }, "order-1", "cs_test_refund123"), "");
  assert.equal(refundIdempotencyKey("order-1"), "schilling-interiors-refund-order-1");
});


test("fulfillment is allowed only for paid orders without an unresolved or completed refund", () => {
  assert.equal(canFulfillOrder({ status: "paid", refundStatus: "none" }), true);
  assert.equal(canFulfillOrder({ status: "paid", refundStatus: "failed" }), true);
  assert.equal(canFulfillOrder({ status: "paid", refundStatus: "pending" }), false);
  assert.equal(canFulfillOrder({ status: "paid", refundStatus: "succeeded" }), false);
  assert.equal(canFulfillOrder({ status: "pending", refundStatus: "none" }), false);
  assert.equal(canFulfillOrder({ status: "paid" }), false);
  assert.equal(canFulfillOrder(null), false);
});

test("public order status exposes only fulfillment and verified HTTPS tracking data", () => {
  const result = publicOrderStatus({
    status: "paid",
    fulfillmentStatus: "shipped",
    trackingCarrier: "UPS",
    trackingNumber: "1ZTEST123",
    trackingUrl: "https://www.ups.com/track?tracknum=1ZTEST123",
    customerEmail: "private@example.test",
    shippingAddress: "not returned"
  });
  assert.deepEqual(result, {
    status: "paid",
    fulfillmentStatus: "shipped",
    tracking: { carrier: "UPS", number: "1ZTEST123", url: "https://www.ups.com/track?tracknum=1ZTEST123" }
  });
  assert.equal(publicOrderStatus({ status: "paid", fulfillmentStatus: "shipped", trackingCarrier: "UPS", trackingNumber: "1Z", trackingUrl: "javascript:alert(1)" }).tracking, null);
  assert.equal(publicOrderStatus({ status: "paid", fulfillmentStatus: "processing", trackingCarrier: "UPS", trackingNumber: "1Z", trackingUrl: "https://example.test" }).tracking, null);
});

test("public order status reports failed and expired checkouts instead of implying payment is pending", () => {
  assert.equal(publicOrderStatus({ status: "failed" }).status, "failed");
  assert.equal(publicOrderStatus({ status: "expired" }).status, "expired");
  assert.equal(publicOrderStatus({ status: "unknown" }).status, "pending");
});


test("unexpected worker failures return a generic error without exposing internal details", async () => {
  const worker = (await import("../src/worker.js")).default;
  const sensitiveMarker = "SQLITE_ERROR: private_table_schema_and_connection_details";
  const db = {
    prepare() {
      throw new Error(sensitiveMarker);
    }
  };

  const response = await worker.fetch(
    new Request("https://shop.example.com/api/products"),
    {
      DB: db,
      STORE_RELEASE_APPROVED: "true",
      STORE_POLICIES_CONFIRMED: "true",
      TAX_CONFIGURATION_CONFIRMED: "true",
      STORE_RETURNS_PRIVACY_POLICIES_CONFIRMED: "true",
      STORE_SHIPPING_FULFILLMENT_CONFIRMED: "true",
      STORE_BACKUP_RESTORE_VERIFIED: "true",
      STORE_END_TO_END_ACCEPTANCE_CONFIRMED: "true"
    }
  );

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "An unexpected server error occurred. Please try again."
  });
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("public catalogue and product publishing stay locked until owner release approval", async () => {
  const worker = (await import("../src/worker.js")).default;
  const token = "x".repeat(40);
  let reads = 0;
  let writes = 0;
  const db = {
    prepare() {
      return {
        all: async () => {
          reads += 1;
          return { results: [{ id: "product-1", slug: "sample-bowl", name: "Sample bowl", description: "Synthetic test product.", collection: "objects", imageUrl: "https://images.example.test/bowl.jpg", priceCents: 2500, inventoryQuantity: 2 }] };
        },
        run: async () => { writes += 1; return { meta: { changes: 1 } }; }
      };
    }
  };
  const hidden = await worker.fetch(new Request("https://shop.example.com/api/products"), { DB: db });
  assert.equal(hidden.status, 200);
  assert.deepEqual(await hidden.json(), { products: [], catalogEnabled: false });
  assert.equal(reads, 0);

  const product = { name: "Sample bowl", slug: "sample-bowl", description: "Synthetic test product.", collection: "objects", imageUrl: "https://images.example.test/bowl.jpg", priceCents: 2500, inventoryQuantity: 2, shippingRequired: true, active: true };
  const blocked = await worker.fetch(new Request("https://shop.example.com/api/admin/products", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify(product)
  }), { ADMIN_API_TOKEN: token, DB: db });
  assert.equal(blocked.status, 503);
  assert.match((await blocked.json()).error, /release gate/);
  assert.equal(writes, 0);

  const approved = await worker.fetch(new Request("https://shop.example.com/api/products"), {
    DB: db, STORE_RELEASE_APPROVED: "true", STORE_POLICIES_CONFIRMED: "true", TAX_CONFIGURATION_CONFIRMED: "true",
    STORE_RETURNS_PRIVACY_POLICIES_CONFIRMED: "true", STORE_SHIPPING_FULFILLMENT_CONFIRMED: "true",
    STORE_BACKUP_RESTORE_VERIFIED: "true", STORE_END_TO_END_ACCEPTANCE_CONFIRMED: "true"
  });
  assert.equal(approved.status, 200);
  const body = await approved.json();
  assert.equal(body.catalogEnabled, true);
  assert.equal(body.products.length, 1);
  assert.equal(reads, 1);
});


test("admin fulfillment route blocks a pending refund before attempting a database update", async () => {
  const worker = (await import("../src/worker.js")).default;
  const token = "x".repeat(40);
  const orderId = "11111111-1111-4111-8111-111111111111";
  const attemptedUpdates = [];
  const db = {
    prepare(sql) {
      return {
        bind() {
          return {
            first: async () => ({
              status: "paid",
              refundStatus: "pending",
              fulfillment_status: "unfulfilled",
              tracking_carrier: null,
              tracking_number: null,
              tracking_url: null
            }),
            run: async () => {
              attemptedUpdates.push(sql);
              return { meta: { changes: 1 } };
            }
          };
        }
      };
    }
  };

  const response = await worker.fetch(
    new Request("https://shop.example.com/api/admin/orders/" + orderId + "/fulfillment", {
      method: "PATCH",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json"
      },
      body: JSON.stringify({ fulfillmentStatus: "processing" })
    }),
    { ADMIN_API_TOKEN: token, DB: db }
  );

  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /blocked while a refund is pending/i);
  assert.equal(attemptedUpdates.length, 0);
});

test("admin fulfillment compare-and-set rejects a refund reserved after the initial order read", async () => {
  const worker = (await import("../src/worker.js")).default;
  const token = "x".repeat(40);
  const orderId = "22222222-2222-4222-8222-222222222222";
  let updateSql = "";
  let updateArgs = [];
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            first: async () => ({
              status: "paid",
              refundStatus: "none",
              fulfillment_status: "unfulfilled",
              tracking_carrier: null,
              tracking_number: null,
              tracking_url: null
            }),
            run: async () => {
              updateSql = sql;
              updateArgs = args;
              // Simulate a concurrent refund reservation changing the row after SELECT.
              return { meta: { changes: 0 } };
            }
          };
        }
      };
    }
  };

  const response = await worker.fetch(
    new Request("https://shop.example.com/api/admin/orders/" + orderId + "/fulfillment", {
      method: "PATCH",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json"
      },
      body: JSON.stringify({ fulfillmentStatus: "processing" })
    }),
    { ADMIN_API_TOKEN: token, DB: db }
  );

  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /changed while saving/i);
  assert.match(updateSql, /refund_status IN \('none', 'failed'\)/);
  assert.equal(updateArgs.at(-1), "unfulfilled");
});


test("Stripe Checkout expiry leaves processing headroom above the 30-minute minimum", () => {
  const requestStartedAt = Date.UTC(2026, 11, 2, 12, 0, 0) + 999;
  const expiresAt = stripeCheckoutSessionExpiresAt(requestStartedAt);
  const requestStartEpochSeconds = Math.floor(requestStartedAt / 1000);
  const lifetimeSeconds = expiresAt - requestStartEpochSeconds;

  assert.equal(lifetimeSeconds, 35 * 60);
  assert.ok(lifetimeSeconds >= 30 * 60, "Expiry must satisfy Stripe's documented minimum");
  assert.ok(lifetimeSeconds <= 24 * 60 * 60, "Expiry must stay within Stripe's documented maximum");
});
