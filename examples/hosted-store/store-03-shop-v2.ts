/**
 * hosted-store · 03 (v2) Shop a Rezolve Commerce v2 store: find, basket, checkout up to Rezolve Pay.
 *
 * For stores on Rezolve Commerce v2 (demo today). Stores on v1 (production today) use store-03-shop instead.
 *
 * Reads the store through Labs for its storefrontUrl, then talks to the store's own Shop API (GraphQL at
 * <storefrontUrl>shop-api) the way a shop's server would: finds an in-stock product, fills a basket (add, change the
 * quantity, add and remove a second product), sets the customer, address and shipping, moves the order to payment and
 * starts a Rezolve Pay checkout. Prices come back in minor units (4500 is 45.00).
 *
 * v2 has no demonstration card: a person pays in Rezolve Pay's form on a web page, so this script stops there and
 * prints what the page and your server do next. No Labs key goes to the Shop API: the first answer carries a
 * `vendure-auth-token` header, sent back as `Authorization: Bearer <token>` on every later call (keep it on your
 * server, one per shopper).
 *
 * This creates a real basket in the store (unpaid). --no-checkout stops before the customer details.
 *
 * Run, from examples/: npx tsx hosted-store/store-03-shop-v2.ts [--sku SKU] [--no-checkout]
 *     [--email E] [--phone P] [--first-name F] [--last-name L] [--street S] [--city C] [--postcode P] [--country GB]
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = dirname(fileURLToPath(import.meta.url));
for (let d = HERE; ; d = dirname(d)) { // the nearest .env above this file
  if (existsSync(join(d, ".env"))) { process.loadEnvFile(join(d, ".env")); break; }
  if (d === dirname(d)) break;
}

// Obviously fake test details by default; Rezolve Pay needs a mobile number (it binds the payment to it).
const DETAILS = {
  email: ["SHOPPER_EMAIL", "test@example.com"],
  phone: ["SHOPPER_PHONE", "+447700900123"],
  "first-name": ["SHOPPER_FIRST_NAME", "Test"],
  "last-name": ["SHOPPER_LAST_NAME", "Shopper"],
  street: ["SHOPPER_STREET", "1 Test Street"],
  city: ["SHOPPER_CITY", "London"],
  postcode: ["SHOPPER_POSTCODE", "SW1A 1AA"],
  country: ["SHOPPER_COUNTRY", "GB"],
} as const;
type Detail = keyof typeof DETAILS;
const { values: opts } = parseArgs({
  options: {
    sku: { type: "string" },
    "no-checkout": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
    email: { type: "string" },
    phone: { type: "string" },
    "first-name": { type: "string" },
    "last-name": { type: "string" },
    street: { type: "string" },
    city: { type: "string" },
    postcode: { type: "string" },
    country: { type: "string" },
  },
});
if (opts.help) {
  console.log("Find, basket and check out up to Rezolve Pay, on the v2 store in STORE_ID."
    + " Creates a real (unpaid) basket in the store.\n\n"
    + "  --sku SKU        the variant to buy; else the first one in stock\n"
    + "  --no-checkout    stop before the customer details\n"
    + Object.entries(DETAILS)
      .map(([name, [env, value]]) => `  --${name.padEnd(15)}default: ${env} in .env, else ${value}`).join("\n"));
  process.exit(0);
}
/** A customer detail: the option, else its variable in .env, else the fake test value. */
const detail = (name: Detail): string => opts[name] || process.env[DETAILS[name][0]] || DETAILS[name][1];

const KEY = process.env.LABS_API_KEY || fail("Set LABS_API_KEY in .env (copy env.example).");
const API = process.env.LABS_BASE_URL || "https://api.rezolvelabs.com/api/v1";
const UA = "labs-playbook-examples/1.0"; // every call sends an explicit User-Agent
const STORE = process.env.STORE_ID || fail("Set STORE_ID in .env (run hosted-store/store-01-create first).");

// The result fields every basket change asks for; ErrorResult covers refusals such as an out-of-stock line.
const ORDER = "__typename ... on Order { code state totalWithTax currencyCode"
  + " lines { id quantity productVariant { sku name } } } ... on ErrorResult { errorCode message }";
const PRODUCTS = "query($skip:Int){ products(options:{take:20, skip:$skip}){ totalItems"
  + " items { name variants { id sku name priceWithTax stockLevel } } } }";
const ADD = `mutation($id:ID!,$q:Int!){ addItemToOrder(productVariantId:$id, quantity:$q){ ${ORDER} } }`;
const ADJUST = `mutation($id:ID!,$q:Int!){ adjustOrderLine(orderLineId:$id, quantity:$q){ ${ORDER} } }`;
const REMOVE = `mutation($id:ID!){ removeOrderLine(orderLineId:$id){ ${ORDER} } }`;
const CUSTOMER = "mutation($i:CreateCustomerInput!){ setCustomerForOrder(input:$i){ __typename"
  + " ... on ErrorResult { errorCode message } } }";
const ADDRESS = "mutation($i:CreateAddressInput!){ setOrderShippingAddress(input:$i){ __typename"
  + " ... on ErrorResult { errorCode message } } }";
const SHIPPING = "{ eligibleShippingMethods { id name priceWithTax } }";
const SET_SHIPPING = "mutation($id:[ID!]!){ setOrderShippingMethod(shippingMethodId:$id){ __typename"
  + " ... on ErrorResult { errorCode message } } }";
const TO_PAYMENT = 'mutation { transitionOrderToState(state:"ArrangingPayment"){ __typename'
  + " ... on Order { code state totalWithTax } ... on ErrorResult { errorCode message } } }";
const START_PAY = "mutation { startRezolvePayCheckout {"
  + " widgetToken widgetScriptUrl widgetIntegrity customerPhone customerEmail } }";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** One Labs call, logged: method, path, status, X-Credits-Charged, and a body preview on errors. */
async function labs(method: string, path: string, body?: unknown): Promise<Response> {
  const res = await fetch(API + path, {
    method,
    headers: { "X-API-KEY": KEY, "User-Agent": UA, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let line = `[labs] ${method} ${path} -> ${res.status} credits=${res.headers.get("X-Credits-Charged") ?? "-"}`;
  if (!res.ok) line += " body=" + (await res.clone().text()).slice(0, 300).replace(/\n/g, " ");
  console.log(line);
  return res;
}

/** The `data` of a successful answer. If the call failed, stops with `what` (the log line above says why). */
async function data_of(res: Response | Promise<Response>, what: string): Promise<any> {
  const answer = await res;
  if (!answer.ok) fail(`${what}: see the body above.`);
  return (await answer.json()).data;
}

let shopApi = ""; // <storefrontUrl>shop-api, set once the store is read
let session: string | null = null; // the shopper's Shop API session: one per shopper, kept on your server

/**
 * One Shop API call, logged: `name`, status, and the error on a failure. Returns the data and an error message.
 *
 * Keeps the session: the first answer's `vendure-auth-token` header goes back as a Bearer token on every later call.
 */
async function shop(name: string, query: string, variables: object = {}): Promise<{ data: any; error: string | null }> {
  const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": UA };
  if (session) headers.Authorization = `Bearer ${session}`;
  const res = await fetch(shopApi, { method: "POST", headers, body: JSON.stringify({ query, variables }) });
  session = res.headers.get("vendure-auth-token") || session;
  const text = await res.text();
  let answer: any = {};
  try { answer = JSON.parse(text); } catch { /* not JSON: the status and body preview say why */ }
  let error = (answer.errors ?? []).map((e: any) => e.message ?? "?").join("; ");
  if (!res.ok && !error) error = text.slice(0, 300).replace(/\n/g, " ");
  console.log(`[shop] ${name} -> ${res.status}` + (error ? ` error=${error}` : ""));
  return { data: answer.data ?? null, error: error || null };
}

/** The result of one Shop API operation. Stops when the call fails or answers an ErrorResult. */
async function result_of(name: string, query: string, variables: object = {}): Promise<any> {
  const { data, error } = await shop(name, query, variables);
  const result = data?.[name];
  if (error || result == null) fail(`${name} failed: ${error ?? "no result"}`);
  if ("errorCode" in result) fail(`${name} refused: ${result.errorCode}: ${result.message}`);
  return result;
}

const money = (minor: number, currency: string) => `${(minor / 100).toFixed(2)} ${currency}`;

function basket(order: any, what: string) {
  const lines = order.lines.map((l: any) => `${l.quantity} x ${l.productVariant.name} (${l.productVariant.sku})`)
    .join(", ") || "empty";
  console.log(`  ${what}: ${lines}; total ${money(order.totalWithTax, order.currencyCode)}`);
}

console.log(`This creates a real (unpaid) basket in the store ${STORE}.`);

// The store, through Labs: a v2 store has its own address (storefrontUrl); use it as it comes.
const store = await data_of(labs("GET", `/commerce/stores/${STORE}`), "Could not read the store");
if (!store.storefrontUrl) {
  fail(`${STORE} has no storefrontUrl: it is on Commerce v1. Use hosted-store/store-03-shop instead.`);
}
shopApi = store.storefrontUrl.replace(/\/+$/, "") + "/shop-api";
console.log(`Store ${store.name} (${store.currency}): Shop API ${shopApi}`);

// Find: page through the products until there is a variant in stock (and a second one for the basket demo).
let pick: any = null;
let other: any = null;
let skip = 0;
let total = 1;
while (skip < total && !(pick && other)) {
  const page = await result_of("products", PRODUCTS, { skip });
  total = page.totalItems;
  skip += 20;
  for (const product of page.items) {
    for (const v of product.variants) {
      if (v.stockLevel === "OUT_OF_STOCK") continue;
      if (!pick && (!opts.sku || v.sku === opts.sku)) pick = v;
      else if (!other && v.id !== pick?.id) other = v;
    }
  }
}
if (!pick) fail(opts.sku ? `No variant ${opts.sku} in stock.` : "The store has no product in stock.");
console.log(`Products: ${total}; picked ${pick.name} (${pick.sku}):`
  + ` ${money(pick.priceWithTax, store.currency)}, ${pick.stockLevel}`);

// Basket: the first call opens the shopper's session and its order.
let order = await result_of("addItemToOrder", ADD, { id: pick.id, q: 1 });
const currency: string = order.currencyCode; // the order's own currency
order = await result_of("adjustOrderLine", ADJUST, { id: order.lines[0].id, q: 2 });
basket(order, "after changing the quantity");
if (other) {
  order = await result_of("addItemToOrder", ADD, { id: other.id, q: 1 });
  basket(order, "with a second product");
  const extra = order.lines.find((l: any) => l.productVariant.sku === other.sku).id;
  order = await result_of("removeOrderLine", REMOVE, { id: extra });
  basket(order, "after removing it");
}
if (opts["no-checkout"]) {
  console.log(`Stopped before checkout. The basket ${order.code} stays open for this session.`);
  process.exit(0);
}

// Checkout, in this order: customer (with a mobile number), address, shipping method, then payment.
await result_of("setCustomerForOrder", CUSTOMER, { i: {
  emailAddress: detail("email"), firstName: detail("first-name"), lastName: detail("last-name"),
  phoneNumber: detail("phone"),
} });
await result_of("setOrderShippingAddress", ADDRESS, { i: {
  fullName: `${detail("first-name")} ${detail("last-name")}`, streetLine1: detail("street"), city: detail("city"),
  postalCode: detail("postcode"), countryCode: detail("country"), phoneNumber: detail("phone"),
} });
const methods: any[] = (await shop("eligibleShippingMethods", SHIPPING)).data?.eligibleShippingMethods ?? [];
if (!methods.length) fail("The store offers no shipping method to this address.");
await result_of("setOrderShippingMethod", SET_SHIPPING, { id: [methods[0].id] });
order = await result_of("transitionOrderToState", TO_PAYMENT);
console.log(`  shipping ${methods[0].name} (${money(methods[0].priceWithTax, currency)});`
  + ` order ${order.code}: ${order.state}, total ${money(order.totalWithTax, currency)}`);
if (order.state === "PaymentSettled") { // nothing to pay (free products, a 100% coupon): the order is complete
  console.log(`Order ${order.code} cost nothing and is complete.`);
  process.exit(0);
}

const started = await shop("startRezolvePayCheckout", START_PAY);
const pay = started.data?.startRezolvePayCheckout;
if (started.error || !pay) {
  fail(`Could not start a Rezolve Pay checkout: ${started.error ?? "no answer"}.\n`
    + "The store owner must connect Rezolve Pay to the store before shoppers can pay.");
}
console.log(`Rezolve Pay checkout started for ${pay.customerPhone} (${pay.customerEmail}),`
  + ` widget token ${pay.widgetToken.slice(0, 12)}…`);

// This script can't take a card: card details go to Rezolve Pay only, in its form on a web page.
console.log(`
Order ${order.code} waits for payment. A web page takes it from here:
  1. Load Rezolve Pay's form:
       <script src="${pay.widgetScriptUrl}"
               integrity="${pay.widgetIntegrity}" crossorigin="anonymous"></script>
  2. Show it, with the values startRezolvePayCheckout answered:
       RezolvePay.mount('#payment', { widgetToken, customerPhone, customerEmail, onSuccess, onFailure, onCancel })
  3. In onSuccess(result), your SERVER (holding this shopper's bearer token) calls
       mutation($input:PaymentInput!){ addPaymentToOrder(input:$input){ __typename
         ... on Order { code state } ... on ErrorResult { errorCode message } } }
     with input {"method": "rezolve-pay", "metadata": {"paymentId": result.paymentId}}.
     If that fails, read query($c:String!){ orderByCode(code:$c){ state } }: PaymentAuthorized or
     PaymentSettled means Rezolve Pay's webhook added the payment already.
On demo, Rezolve Pay is in test mode: pay with the Stripe test card 4242 4242 4242 4242.`);
