const grid = document.getElementById("product-grid");
const catalogStatus = document.getElementById("catalog-status");
const emptyCatalog = document.getElementById("empty-catalog");
const cartContainer = document.getElementById("cart-items");
const cartCount = document.getElementById("cart-count");
const subtotalNode = document.getElementById("cart-subtotal");
const checkoutForm = document.getElementById("checkout-form");
const checkoutButton = document.getElementById("checkout-button");
const checkoutMessage = document.getElementById("checkout-message");
let products = []; let config = { checkoutEnabled: false, catalogEnabled: false, turnstileSiteKey: "" }; let captchaToken = ""; let widgetId = null;
let cart = loadCart();
function loadCart() {
  try {
    const value = JSON.parse(localStorage.getItem("schilling-store-cart") || "[]");
    if (!Array.isArray(value)) return [];
    // Drop malformed entries and merge duplicate ids (clamped to the cap).
    const byId = new Map();
    for (const item of value) {
      if (typeof item?.id !== "string" || !Number.isInteger(item.quantity)) continue;
      const quantity = Math.min(10, (byId.get(item.id) ?? 0) + item.quantity);
      if (quantity > 0) byId.set(item.id, quantity);
    }
    return [...byId].map(([id, quantity]) => ({ id, quantity }));
  } catch { return []; }
}
function saveCart() {
  try { localStorage.setItem("schilling-store-cart", JSON.stringify(cart)); }
  catch { /* Storage may be unavailable (private mode); the bag still works in-memory. */ }
  renderCart();
}
const moneyFormatter = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function money(cents) { return moneyFormatter.format((Number(cents) || 0) / 100); }
function addText(parent, tag, value, className) {
  const item = document.createElement(tag); item.textContent = value; if (className) item.className = className; parent.append(item); return item;
}
function addToCart(id) {
  const found = cart.find((item) => item.id === id);
  if (found) found.quantity = Math.min(10, found.quantity + 1); else cart.push({ id, quantity: 1 });
  saveCart(); checkoutMessage.textContent = "Added to your bag.";
}
function renderProducts() {
  grid.replaceChildren(); emptyCatalog.hidden = products.length > 0;
  for (const product of products) {
    const article = document.createElement("article"); article.className = "product-card";
    const image = document.createElement("img"); image.className = "product-image"; image.src = product.imageUrl; image.alt = product.name; image.loading = "lazy"; image.referrerPolicy = "no-referrer"; article.append(image);
    const copy = document.createElement("div"); copy.className = "product-copy";
    addText(copy, "p", String(product.collection ?? "").toUpperCase(), "eyebrow"); addText(copy, "h3", product.name); addText(copy, "p", product.description);
    const bottom = document.createElement("div"); bottom.className = "product-bottom"; addText(bottom, "span", money(product.priceCents), "price");
    const button = addText(bottom, "button", product.inventoryQuantity === 0 ? "Sold out" : "Add to bag", "small-button");
    button.type = "button"; button.disabled = product.inventoryQuantity === 0; button.addEventListener("click", () => addToCart(product.id));
    copy.append(bottom); article.append(copy); grid.append(article);
  }
}
function renderCart() {
  cartContainer.replaceChildren(); let count = 0; let subtotal = 0;
  for (const item of cart) {
    const product = products.find((entry) => entry.id === item.id); if (!product) continue;
    const quantity = Math.min(item.quantity, product.inventoryQuantity === null ? 10 : Math.max(0, product.inventoryQuantity)); if (!quantity) continue;
    count += quantity; subtotal += quantity * product.priceCents;
    const row = document.createElement("div"); row.className = "cart-row"; const detail = document.createElement("div");
    addText(detail, "strong", product.name); addText(detail, "small", money(product.priceCents));
    const controls = document.createElement("div"); controls.className = "quantity-control";
    const minus = addText(controls, "button", "−"); minus.type = "button"; minus.setAttribute("aria-label", "Remove one " + product.name); minus.addEventListener("click", () => changeQuantity(item.id, -1));
    addText(controls, "span", String(quantity));
    const plus = addText(controls, "button", "+"); plus.type = "button"; plus.setAttribute("aria-label", "Add one " + product.name); plus.disabled = quantity >= 10 || (product.inventoryQuantity !== null && quantity >= product.inventoryQuantity); plus.addEventListener("click", () => changeQuantity(item.id, 1));
    const remove = addText(row, "button", "Remove", "remove"); remove.type = "button"; remove.addEventListener("click", () => { cart = cart.filter((entry) => entry.id !== item.id); saveCart(); });
    row.append(detail, controls, remove); cartContainer.append(row);
  }
  if (!count) addText(cartContainer, "p", "Your bag is currently empty.", "muted");
  cartCount.textContent = String(count); subtotalNode.textContent = money(subtotal); checkoutButton.disabled = !config.checkoutEnabled || !count || !captchaToken;
}
function changeQuantity(id, delta) {
  cart = cart.map((item) => item.id === id ? { ...item, quantity: Math.max(0, Math.min(10, item.quantity + delta)) } : item).filter((item) => item.quantity > 0); saveCart();
}
async function initialize() {
  try {
    const responses = await Promise.all([
      fetch("/api/config", { signal: AbortSignal.timeout(15_000) }),
      fetch("/api/products", { signal: AbortSignal.timeout(15_000) }),
    ]);
    if (responses.some((response) => !response.ok)) throw new Error("The store service is not connected yet.");
    config = await responses[0].json(); const data = await responses[1].json();
    const catalogEnabled = config.catalogEnabled === true && data.catalogEnabled !== false;
    products = catalogEnabled && Array.isArray(data.products) ? data.products : [];
    if (catalogEnabled) catalogStatus.textContent = products.length + " products available";
    else { catalogStatus.textContent = "Catalogue not approved for publication"; emptyCatalog.textContent = "The Schilling Interiors catalogue is being prepared and is not yet available for public browsing."; }
    renderProducts(); renderCart();
    if (!catalogEnabled) checkoutMessage.textContent = "The catalogue and checkout remain unpublished until the owner confirms the complete store release gate.";
    else if (!config.checkoutEnabled) checkoutMessage.textContent = "Checkout is not activated yet. The catalogue is available for browsing.";
    else if (!config.turnstileSiteKey) checkoutMessage.textContent = "The anti-bot service is not configured.";
    if (config.checkoutEnabled && config.turnstileSiteKey && window.turnstile) {
      widgetId = window.turnstile.render("#turnstile-widget", { sitekey: config.turnstileSiteKey, callback: (value) => { captchaToken = value; renderCart(); }, "expired-callback": () => { captchaToken = ""; renderCart(); }, "error-callback": () => { captchaToken = ""; renderCart(); } });
    }
    if (new URLSearchParams(location.search).get("cancelled") === "1") checkoutMessage.textContent = "Checkout was cancelled. Your bag is still here.";
  } catch (error) { catalogStatus.textContent = "Store service not connected"; checkoutMessage.textContent = error instanceof Error ? error.message : "The store service is not connected yet."; checkoutButton.disabled = true; }
}
checkoutForm.addEventListener("submit", async (event) => {
  event.preventDefault(); if (!config.checkoutEnabled || !captchaToken || !cart.length) return;
  checkoutButton.disabled = true; checkoutMessage.textContent = "Preparing secure checkout…";
  try {
    const response = await fetch("/api/checkout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items: cart, email: document.getElementById("email")?.value.trim() ?? "", turnstileToken: captchaToken }), signal: AbortSignal.timeout(30_000) });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.url) throw new Error(data?.error || "Checkout could not be started.");
    // Only follow an HTTPS checkout URL returned by our own API.
    const checkoutUrl = new URL(data.url);
    if (checkoutUrl.protocol !== "https:") throw new Error("Checkout could not be started.");
    location.assign(checkoutUrl.toString());
  } catch (error) {
    checkoutMessage.textContent = error instanceof Error ? error.message : "Checkout could not be started."; if (window.turnstile && widgetId !== null) window.turnstile.reset(widgetId); captchaToken = ""; renderCart();
  }
});
initialize();
