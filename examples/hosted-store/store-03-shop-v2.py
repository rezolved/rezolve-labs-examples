"""hosted-store · 03 (v2) Shop a Rezolve Commerce v2 store: find, basket, checkout up to Rezolve Pay.

For stores on Rezolve Commerce v2 (demo today). Stores on v1 (production today) use store-03-shop instead.

Reads the store through Labs for its storefrontUrl, then talks to the store's own Shop API (GraphQL at
<storefrontUrl>shop-api) the way a shop's server would: finds an in-stock product, fills a basket (add, change the
quantity, add and remove a second product), sets the customer, address and shipping, moves the order to payment and
starts a Rezolve Pay checkout. Prices come back in minor units (4500 is 45.00).

v2 has no demonstration card: a person pays in Rezolve Pay's form on a web page, so this script stops there and
prints what the page and your server do next. No Labs key goes to the Shop API: the first answer carries a
`vendure-auth-token` header, sent back as `Authorization: Bearer <token>` on every later call (keep it on your
server, one per shopper).

This creates a real basket in the store (unpaid). --no-checkout stops before the customer details.

Run, from examples/: uv run python hosted-store/store-03-shop-v2.py [--sku SKU] [--no-checkout]
    [--email E] [--phone P] [--first-name F] [--last-name L] [--street S] [--city C] [--postcode P] [--country GB]
"""
import argparse, json, os, pathlib, sys, urllib.error, urllib.request

sys.stdout.reconfigure(line_buffering=True)
HERE = pathlib.Path(__file__).resolve().parent
ENV = next((d / ".env" for d in HERE.parents if (d / ".env").exists()), HERE.parent.parent / ".env")
for line in ENV.read_text().splitlines() if ENV.exists() else []:
    k, _, v = line.partition("=")
    if k.strip() and not k.lstrip().startswith("#"):
        os.environ.setdefault(k.strip(), v.strip())
KEY = os.environ.get("LABS_API_KEY") or sys.exit("Set LABS_API_KEY in .env (copy env.example).")
API = os.environ.get("LABS_BASE_URL") or "https://api.rezolvelabs.com/api/v1"
UA = "labs-playbook-examples/1.0"  # every call sends an explicit User-Agent
STORE = os.environ.get("STORE_ID") or sys.exit("Set STORE_ID in .env (run hosted-store/store-01-create first).")

# The result fields every basket change asks for; ErrorResult covers refusals such as an out-of-stock line.
ORDER = "__typename ... on Order { code state totalWithTax currencyCode" \
        " lines { id quantity productVariant { sku name } } } ... on ErrorResult { errorCode message }"
PRODUCTS = "query($skip:Int){ products(options:{take:20, skip:$skip}){ totalItems" \
           " items { name variants { id sku name priceWithTax stockLevel } } } }"
ADD = "mutation($id:ID!,$q:Int!){ addItemToOrder(productVariantId:$id, quantity:$q){ %s } }" % ORDER
ADJUST = "mutation($id:ID!,$q:Int!){ adjustOrderLine(orderLineId:$id, quantity:$q){ %s } }" % ORDER
REMOVE = "mutation($id:ID!){ removeOrderLine(orderLineId:$id){ %s } }" % ORDER
CUSTOMER = "mutation($i:CreateCustomerInput!){ setCustomerForOrder(input:$i){ __typename" \
           " ... on ErrorResult { errorCode message } } }"
ADDRESS = "mutation($i:CreateAddressInput!){ setOrderShippingAddress(input:$i){ __typename" \
          " ... on ErrorResult { errorCode message } } }"
SHIPPING = "{ eligibleShippingMethods { id name priceWithTax } }"
SET_SHIPPING = "mutation($id:[ID!]!){ setOrderShippingMethod(shippingMethodId:$id){ __typename" \
               " ... on ErrorResult { errorCode message } } }"
TO_PAYMENT = 'mutation { transitionOrderToState(state:"ArrangingPayment"){ __typename' \
             " ... on Order { code state totalWithTax } ... on ErrorResult { errorCode message } } }"
START_PAY = "mutation { startRezolvePayCheckout {" \
            " widgetToken widgetScriptUrl widgetIntegrity customerPhone customerEmail } }"

def labs(method, path, body=None):
    """One Labs call, logged: method, path, status, X-Credits-Charged, and a body preview on errors."""
    req = urllib.request.Request(API + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={"X-API-KEY": KEY, "Content-Type": "application/json", "User-Agent": UA})
    try:
        resp = urllib.request.urlopen(req, timeout=120)
    except urllib.error.HTTPError as e:
        resp = e
    out = resp.read()
    print(f"[labs] {method} {path} -> {resp.status} credits={resp.headers.get('X-Credits-Charged', '-')}"
          + ("" if resp.status < 400 else " body=" + out.decode(errors="replace")[:300].replace("\n", " ")))
    return resp.status, out

def data_of(answer, what):
    """The `data` of a successful answer. If the call failed, stops with `what` (the log line above says why)."""
    status, body = answer
    if status >= 300:
        sys.exit(f"{what}: see the body above.")
    return json.loads(body)["data"]

SESSION: dict[str, str | None] = {"token": None}  # the shopper's Shop API session: one per shopper, kept on your server

def shop(name, query, variables=None):
    """One Shop API call, logged: `name`, status, and the error on a failure. Returns (data, error message or None).

    Keeps the session: the first answer's `vendure-auth-token` header goes back as a Bearer token on every later call.
    """
    headers: dict[str, str] = {"Content-Type": "application/json", "User-Agent": UA}
    if SESSION["token"]:
        headers["Authorization"] = f"Bearer {SESSION['token']}"
    req = urllib.request.Request(SHOP_API, method="POST", headers=headers,
                                 data=json.dumps({"query": query, "variables": variables or {}}).encode())
    try:
        resp = urllib.request.urlopen(req, timeout=120)
    except urllib.error.HTTPError as e:
        resp = e
    token = resp.headers.get("vendure-auth-token")
    if isinstance(token, str) and token:
        SESSION["token"] = token
    status: int = resp.status or 0
    out = resp.read()
    try:
        answer = json.loads(out)
    except ValueError:
        answer = {}
    errors = "; ".join(e.get("message", "?") for e in answer.get("errors") or [])
    if status >= 400 and not errors:
        errors = out.decode(errors="replace")[:300].replace("\n", " ")
    print(f"[shop] {name} -> {status}" + (f" error={errors}" if errors else ""))
    return answer.get("data"), errors or None

def result_of(name, query, variables=None):
    """The result of one Shop API operation. Stops when the call fails or answers an ErrorResult."""
    data, error = shop(name, query, variables)
    result = (data or {}).get(name)
    if error or result is None:
        sys.exit(f"{name} failed: {error or 'no result'}")
    if "errorCode" in result:
        sys.exit(f"{name} refused: {result['errorCode']}: {result['message']}")
    return result

def money(minor, currency):
    return f"{minor / 100:.2f} {currency}"

def basket(order, what):
    lines = ", ".join(f"{l['quantity']} x {l['productVariant']['name']} ({l['productVariant']['sku']})"
                      for l in order["lines"]) or "empty"
    print(f"  {what}: {lines}; total {money(order['totalWithTax'], order['currencyCode'])}")

cli = argparse.ArgumentParser(description="Find, basket and check out up to Rezolve Pay, on the v2 store in STORE_ID."
                                          " Creates a real (unpaid) basket in the store.")
cli.add_argument("--sku", help="the variant to buy (its SKU); else the first one in stock")
cli.add_argument("--no-checkout", action="store_true", help="stop before the customer details")
# Obviously fake test details by default; Rezolve Pay needs a mobile number (it binds the payment to it).
for flag, env, default in (("--email", "SHOPPER_EMAIL", "test@example.com"),
                           ("--phone", "SHOPPER_PHONE", "+447700900123"),
                           ("--first-name", "SHOPPER_FIRST_NAME", "Test"),
                           ("--last-name", "SHOPPER_LAST_NAME", "Shopper"),
                           ("--street", "SHOPPER_STREET", "1 Test Street"),
                           ("--city", "SHOPPER_CITY", "London"),
                           ("--postcode", "SHOPPER_POSTCODE", "SW1A 1AA"),
                           ("--country", "SHOPPER_COUNTRY", "GB")):
    cli.add_argument(flag, default=os.environ.get(env) or default, help=f"default: {env} in .env, else {default}")
args = cli.parse_args()
print(f"This creates a real (unpaid) basket in the store {STORE}.")

# The store, through Labs: a v2 store has its own address (storefrontUrl); use it as it comes.
store = data_of(labs("GET", f"/commerce/stores/{STORE}"), "Could not read the store")
if not store.get("storefrontUrl"):
    sys.exit(f"{STORE} has no storefrontUrl: it is on Commerce v1. Use hosted-store/store-03-shop instead.")
SHOP_API = store["storefrontUrl"].rstrip("/") + "/shop-api"
print(f"Store {store['name']} ({store['currency']}): Shop API {SHOP_API}")

# Find: page through the products until there is a variant in stock (and a second one for the basket demo).
pick, other, skip, total = None, None, 0, 1
while skip < total and not (pick and other):
    page = result_of("products", PRODUCTS, {"skip": skip})
    total, skip = page["totalItems"], skip + 20
    for product in page["items"]:
        for v in product["variants"]:
            if v["stockLevel"] == "OUT_OF_STOCK":
                continue
            if not pick and (not args.sku or v["sku"] == args.sku):
                pick = v
            elif not other and v["id"] != (pick or {}).get("id"):
                other = v
if not pick:
    sys.exit(f"No variant {args.sku} in stock." if args.sku else "The store has no product in stock.")
print(f"Products: {total}; picked {pick['name']} ({pick['sku']}):"
      f" {money(pick['priceWithTax'], store['currency'])}, {pick['stockLevel']}")

# Basket: the first call opens the shopper's session and its order.
order = result_of("addItemToOrder", ADD, {"id": pick["id"], "q": 1})
currency = order["currencyCode"]  # the order's own currency
order = result_of("adjustOrderLine", ADJUST, {"id": order["lines"][0]["id"], "q": 2})
basket(order, "after changing the quantity")
if other:
    order = result_of("addItemToOrder", ADD, {"id": other["id"], "q": 1})
    basket(order, "with a second product")
    extra = next(l["id"] for l in order["lines"] if l["productVariant"]["sku"] == other["sku"])
    order = result_of("removeOrderLine", REMOVE, {"id": extra})
    basket(order, "after removing it")
if args.no_checkout:
    print(f"Stopped before checkout. The basket {order['code']} stays open for this session.")
    sys.exit(0)

# Checkout, in this order: customer (with a mobile number), address, shipping method, then payment.
result_of("setCustomerForOrder", CUSTOMER, {"i": {"emailAddress": args.email, "firstName": args.first_name,
                                                  "lastName": args.last_name, "phoneNumber": args.phone}})
result_of("setOrderShippingAddress", ADDRESS, {"i": {
    "fullName": f"{args.first_name} {args.last_name}", "streetLine1": args.street, "city": args.city,
    "postalCode": args.postcode, "countryCode": args.country, "phoneNumber": args.phone}})
methods = (shop("eligibleShippingMethods", SHIPPING)[0] or {}).get("eligibleShippingMethods") or []
if not methods:
    sys.exit("The store offers no shipping method to this address.")
result_of("setOrderShippingMethod", SET_SHIPPING, {"id": [methods[0]["id"]]})
order = result_of("transitionOrderToState", TO_PAYMENT)
print(f"  shipping {methods[0]['name']} ({money(methods[0]['priceWithTax'], currency)});"
      f" order {order['code']}: {order['state']}, total {money(order['totalWithTax'], currency)}")
if order["state"] == "PaymentSettled":  # nothing to pay (free products, a 100% coupon): the order is complete
    print(f"Order {order['code']} cost nothing and is complete.")
    sys.exit(0)

data, error = shop("startRezolvePayCheckout", START_PAY)
pay = (data or {}).get("startRezolvePayCheckout")
if error or not pay:
    sys.exit(f"Could not start a Rezolve Pay checkout: {error or 'no answer'}.\n"
             "The store owner must connect Rezolve Pay to the store before shoppers can pay.")
print(f"Rezolve Pay checkout started for {pay['customerPhone']} ({pay['customerEmail']}),"
      f" widget token {pay['widgetToken'][:12]}…")

# This script can't take a card: card details go to Rezolve Pay only, in its form on a web page.
print(f"""
Order {order['code']} waits for payment. A web page takes it from here:
  1. Load Rezolve Pay's form:
       <script src="{pay['widgetScriptUrl']}"
               integrity="{pay['widgetIntegrity']}" crossorigin="anonymous"></script>
  2. Show it, with the values startRezolvePayCheckout answered:
       RezolvePay.mount('#payment', {{ widgetToken, customerPhone, customerEmail, onSuccess, onFailure, onCancel }})
  3. In onSuccess(result), your SERVER (holding this shopper's bearer token) calls
       mutation($input:PaymentInput!){{ addPaymentToOrder(input:$input){{ __typename
         ... on Order {{ code state }} ... on ErrorResult {{ errorCode message }} }} }}
     with input {{"method": "rezolve-pay", "metadata": {{"paymentId": result.paymentId}}}}.
     If that fails, read query($c:String!){{ orderByCode(code:$c){{ state }} }}: PaymentAuthorized or
     PaymentSettled means Rezolve Pay's webhook added the payment already.
On demo, Rezolve Pay is in test mode: pay with the Stripe test card 4242 4242 4242 4242.""")
