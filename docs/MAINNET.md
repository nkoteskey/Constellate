# Turning on real money and Autonomi

Everything here is **off by default**. Nothing spends, charges or stores on a
paid network until you set the switches below on the machine that runs
`constellate serve`. Do test mode first: it uses Stripe test keys and USDC on
Base Sepolia, so you can try every step without real money.

Secrets go in the encrypted key vault on that machine, typed at a hidden prompt.
They are never stored in git, in records, in `serve.env` or in the browser.

```sh
constellate keys set cdp              # only with CONSTELLATE_X402_FACILITATOR=cdp (section 6)
constellate keys set stripe           # test mode only for now (sections 1–3 are paused)
constellate keys set stripe-webhook   # whsec_… from the webhook below
```

> **Paused for live money, pending a redesign: sections 1–3** (credit bought by
> card or USDC deposit to this computer's owner, then paid out to
> contributors). Try them in test mode only; don't turn them on with
> `CONSTELLATE_PAYMENTS=live`. Everything from section 4 on is unaffected.

## 1. Credit funded by card (Stripe) (paused for live)

1. In the Stripe Dashboard, create an API key (test mode first).
2. Get webhooks to the hub, one of two ways:
   - **A public address for the webhook alone:** add a webhook endpoint
     `https://<public address>/api/funds/stripe/webhook` for the events
     `checkout.session.completed` and `checkout.session.async_payment_succeeded`,
     and copy its signing secret. Only routes that prove themselves (this
     webhook, by Stripe's signature) answer from a public address; the app's
     pages, changes and checkout serve this computer only (section 4), so this
     is not a hub where other people top up by card.
   - **A hub on your own computer** (no public address): the Stripe CLI
     forwards events to it. It listens in a sandbox (test mode) by default
     ([docs.stripe.com/cli/listen](https://docs.stripe.com/cli/listen)):
     ```sh
     stripe listen \
       --events checkout.session.completed,checkout.session.async_payment_succeeded \
       --forward-to http://127.0.0.1:4747/api/funds/stripe/webhook
     ```
     It prints a `whsec_…` signing secret when it starts (`stripe listen
     --print-secret` prints it alone). Test and live secrets are different
     ([docs.stripe.com/webhooks](https://docs.stripe.com/webhooks)), so store
     the one for the mode you run in. Live card payments (`--live`) are paused
     with the rest of this section. Payments made while the CLI isn't running
     aren't forwarded; Stripe's Dashboard can resend them.
3. Store both keys as above, and set `CONSTELLATE_PUBLIC_URL=http://127.0.0.1:4747`
   so Stripe returns you to this computer's page.

The owner, on this computer, then chooses **Add $5 / $20 / $50 → Card** on the
Me page (checkout is owner-only, section 4). The credit is added when Stripe's
signed webhook says the payment succeeded, and only once per payment, even if
Stripe sends the webhook again. Stripe can't currently turn
a card payment into USDC on-chain, so card top-ups become credit here, and
payouts happen in USDC (below).

## 2. Credit funded by USDC from MetaMask (Base) (paused for live)

Set `CONSTELLATE_USDC_DEPOSIT_ADDRESS=0x…`, your MetaMask account. The page asks
the person's MetaMask to:

1. Switch to Base (or Base Sepolia in test mode).
2. Send USDC to that address.
3. Sign a free message proving the transfer came from them.

The hub reads the transaction from the chain (`CONSTELLATE_BASE_RPC`, default
the public Base RPC). It waits for 5 confirmations live (1 in test mode). It
credits the exact amount, once, to the identity that signed. USDC has six
decimals, the same unit as the app's micro-dollars.

- USDC on Base: `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` (chain 8453)
- USDC on Base Sepolia: `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (chain 84532)

## 3. Paying contributors (paused for live)

Contributors set a payout address on their Me page. It is a record signed by
their own key, so only they can change it. Open `http://127.0.0.1:4747/#/treasury`
on the hub's own machine; the page refuses requests from anywhere else. For each
person owed at least `CONSTELLATE_MIN_PAYOUT_MICRO` (default $1), press **Pay
with MetaMask**. Once the transfer is confirmed on-chain for the full amount,
their credit is debited. The server never holds a key that can spend.

## 4. Switches, and where to put them

```sh
CONSTELLATE_PAYMENTS=test            # test mode: Stripe test keys, Base Sepolia
CONSTELLATE_PAYMENTS=live            # real money...
CONSTELLATE_MAINNET_APPROVED=yes     # ...only with this as well
```

A live Stripe key is refused in test mode, and a test key in live mode. Every
balance change is a line in `~/.constellate/credits-<mode>.jsonl`, an
append-only journal you can audit or replay.

### serve.env

So the switches don't depend on how `constellate serve` (or the desktop app,
which runs it) was started, put them in `serve.env` in the Constellate home
folder (`~/.constellate/serve.env`, or `$CONSTELLATE_HOME/serve.env`). One
`KEY=VALUE` per line; `#` starts a comment. For example, Autonomi storage and
x402 on, with the paused sections 1–3 left off (no Stripe keys stored, no
deposit address):

```sh
CONSTELLATE_PAYMENTS=live
CONSTELLATE_MAINNET_APPROVED=yes
CONSTELLATE_X402_FACILITATOR=cdp
CONSTELLATE_ARCHIVE=autonomi
CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO=200000000000000000000   # 200 ANT a day
CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI=2000000000000000     # 0.002 ETH of gas a day
ANTD_URL=http://127.0.0.1:8084
```

Only the non-secret switches are read: the ones above, plus
`CONSTELLATE_PUBLIC_URL`, `CONSTELLATE_USDC_DEPOSIT_ADDRESS`,
`CONSTELLATE_AUTONOMI_PAYMENT_MODE`, `CONSTELLATE_BASE_RPC`,
`CONSTELLATE_MIN_CONFIRMATIONS`, `CONSTELLATE_MIN_PAYOUT_MICRO`,
`CONSTELLATE_TOPUP_MAX_USD` and `CONSTELLATE_LIBRARY`. A line that names a
secret, or whose value looks like a key (`sk_…`, `whsec_…`, a 64-hex private
key, in any case), is refused and reported by name only, never by value; a
name that isn't shaped like a switch isn't printed at all, since a pasted key
can land where a name goes. URL switches (`ANTD_URL`,
`CONSTELLATE_X402_FACILITATOR`, `CONSTELLATE_PUBLIC_URL`,
`CONSTELLATE_BASE_RPC`) must be plain http(s) URLs with no username,
password, query or long opaque path segment, any of which can carry a key. A
variable already set in the real environment wins over the file. **Every
command reads it** (`serve`, `autonomi status`, `library run` and the rest), so
they all see the same archive and caps; `serve` prints which lines it applied,
kept and refused when it starts, the others only what they refused.

The app's own page (`http://127.0.0.1:4747`) serves this computer only, and its
change routes accept changes only from itself: every change (POST) must name
this computer and port as its `Host`, carry no `Origin` or this page's own, and
send JSON. Another website open in the same browser, or a DNS name pointed at
127.0.0.1, gets `403`. The only routes that answer callers from elsewhere are
the ones that prove themselves (the Stripe webhook's signature, x402
sponsoring's payment). Owner-only actions (approving the wallet, card checkout,
payouts) also require a visitor on this computer under a local host name.

**Never point a tunnel or reverse proxy that rewrites `Host` at this port.** The
app tells the owner from everyone else by the connection and the `Host` it
names: a tunnel or proxy that passes the public `Host` through gets `403` on
every change, but one that rewrites `Host` to `127.0.0.1` or `localhost` (some
do by default) makes every visitor look like the owner, able to approve the
wallet and spend from it.

## 5. Autonomi permanent storage (mainnet)

The hub talks to a local `antd` daemon, which holds the wallet. Constellate
holds no key for it, and needs no pointer key: the address of the current
index is a record this computer signs (`archive_index`), which travels by
gossip and is checked against this computer's own keys when it's read.

1. **Run a mainnet `antd` of its own.** If this computer already runs an
   `antd` (for a local test network, or for something else), leave it alone
   and start a second one on other ports:
   ```sh
   AUTONOMI_WALLET_KEY=<the wallet's private key> \
     antd --network default --rest-port 8084 --grpc-port 50053
   ```
   `--network default` is the public network, and its payments default to
   Arbitrum One. **Don't set `EVM_RPC_URL`, `EVM_PAYMENT_TOKEN_ADDRESS`,
   `EVM_PAYMENT_VAULT_ADDRESS` or `EVM_DATA_PAYMENTS_ADDRESS` for the public
   network:** antd's daemon reference warns that any of them switches it to a
   custom payment format that nodes reject. Each `antd` writes its ports to a
   `daemon.port` file in its data folder, and the newest one started overwrites
   it; Constellate always uses `ANTD_URL`, but other tools that find antd
   through that file will then find this one.
2. **Fund the wallet** from MetaMask, both on Arbitrum One: **ANT** for storage
   and **ETH** for gas. Gas is most of the real cost (below). Send only a few
   days' worth of ETH: the wallet's balance is the one hard limit.
3. **Set** `CONSTELLATE_ARCHIVE=autonomi`, `CONSTELLATE_MAINNET_APPROVED=yes`,
   both daily caps and `ANTD_URL=http://127.0.0.1:8084` (in `serve.env`, as
   above). Without both caps the hub refuses to start the archive.
4. **Check, then approve once.** `constellate autonomi status` shows the
   network, wallet, balances and both budgets. `constellate autonomi quote`
   prices an upload for free. Then `constellate autonomi approve` lets antd
   spend the tokens; it refuses unless antd is on Autonomi mainnet.

You can also top up this wallet from the page on this computer ("Top up storage",
docs/STORAGE.md): USDC on Base becomes ANT and a little ETH. If they hold no
USDC, "Buy it with your Coinbase account" opens Coinbase Onramp. That needs
`constellate keys set cdp` here and a Coinbase account for the buyer (guest
checkout ended 2026-06-30). A new CDP project's Onramp runs in trial mode, with
low limits, until you apply under Payments → Onramp & Offramp in the CDP portal.

What happens on every upload:

- antd's `/health` must say `network: default` and `evm_network: arbitrum-one`,
  or nothing is uploaded (`serve` checks it at start, and the archive checks it
  again before its first payment).
- It is priced first, for free (`/v1/data/cost`, which quotes both the ANT and
  the estimated gas). A quote without both figures as whole numbers is refused,
  never counted as zero. The ANT is reserved at **2×** the quote (the first
  mainnet upload paid about 1.65× its ANT quote) and the gas at **1.5×**, since
  antd's gas figure is an estimate. If either would pass today's cap, it is refused **before
  anything is paid**. The quote counts against the day as soon as it passes,
  so uploads running at once can't pass a cap together, and an upload that
  fails stays counted (a failed upload can still have paid). Both totals are
  kept in `autonomi-spend.json` in the Constellate home folder, so a restart,
  or `constellate library run` beside `serve`, counts against the same day; a
  lock file beside it (`autonomi-spend.json.lock`) keeps two processes from
  both passing a cap. A lock left by a crashed process is taken over after 30
  seconds, by one waiter at a time (`autonomi-spend.json.lock.takeover`); a
  takeover file a crash left behind is removed after 60 seconds. They start
  again at midnight UTC.
- After paying, it is read back and compared byte for byte before it counts as
  stored. A paid upload is never retried automatically, except the index: one
  that fails, even after paying, stays pending and is written (and paid for)
  again at the next library run or when the hub closes, because nothing it
  names can be found until it is. If this computer's clock is behind the
  newest index it trusts, a new index would never be found, so library runs
  and index writes refuse before paying anything until the clock is right.
- Published records are **not** uploaded one by one: they travel by gossip, and
  go up in bundles (the daily library, self-store). Named pointers live in one
  index, written at most every 10 minutes and only when something changed. The
  daily library writes its index straight away, before its records count as
  archived, and closing the hub writes a pending change. If a cap or a failed
  upload stops the library after its bundle is paid (at the manifest or the
  index), the next run finishes that upload instead of bundling and paying for
  it again, and its records count as archived only once a written index this
  computer trusts names the new manifest.
- **Start with the same identity.** The index is trusted only when signed by a
  key this computer has used for it; those keys and the newest index address
  are kept in `autonomi-index.json` in the Constellate home folder, so a start
  before x0x is up (a different signing key) still finds the library. If this
  computer has archived before and can't find the newest index it signed, it
  refuses to read or write pointers rather than start an empty index over the
  old one: restore the home folder (or that file and the records) first.

### What the caps mean in dollars

At example prices of **$0.02 per ANT** and **$1,400 per ETH** (as of
2026-12-04; check the day's prices, both move):

| Cap | Setting | At most a day |
|---|---|---|
| Storage | `CONSTELLATE_AUTONOMI_DAILY_CAP_ATTO=200000000000000000000` (200 ANT) | $4.00 |
| Gas | `CONSTELLATE_AUTONOMI_DAILY_GAS_CAP_WEI=2000000000000000` (0.002 ETH) | $2.80 |

So the most the caps allow is about **$6.80 a day**. In practice the gas cap
binds first. A real mainnet antd quoted every upload Constellate makes (a few
KB to a few MB is 3 chunks) at about 0.17–0.57 ANT plus **0.00015 ETH** of gas,
paying chunk by chunk. Each upload reserves 1.5 × 0.00015 = 0.000225 ETH, so
0.002 ETH allows **8 uploads a day**. 8 uploads at the quoted 0.00015 ETH and
about 0.2 ANT is about 0.0012 ETH ($1.68) and 1.6 ANT ($0.03): a day at the cap
is about **$1.71**, nearly all of it gas, and at most $2.80 of gas if antd's
estimate is as far off as the margin allows.

What uses those uploads:

| What | Uploads |
|---|---|
| The daily library (`constellate library run`) | 3 a day (bundle, manifest, index) |
| The index of named pointers | 1 per flush, at most every 10 minutes, only after a change |
| Cluster summaries (every 6 hours) | 1 per new summary |
| Agent memory (`memory_put`) | 2 per note |
| Self-store (on request) | 1 each |
| Storing for others (x402) | 1 each, paid for by the buyer |

When a cap is reached, the rest wait until the next day: the upload is refused
with "nothing was paid", and a pending index change is kept for the next flush.
8 a day is tight: the library takes 3 and cluster summaries up to 4, so at
0.002 ETH a busy day runs out. 0.003 ETH of gas a day allows 13.

**Merkle payment** pays for a batch of chunks in one transaction, quoted at a
third of the gas (0.00005 ETH, 26 uploads a day under the same cap with the
margin).
antd's default (`auto`) only uses it from 64 chunks, larger than anything
Constellate uploads. Setting `CONSTELLATE_AUTONOMI_PAYMENT_MODE=merkle` asks
for it on every upload; it hasn't been tried with real money yet (below).

The caps count what antd quotes. antd calls its gas figure a fixed estimate,
not a live gas price, and its upload response reports no amount paid, so the
real spend can differ. The wallet's balance is the hard limit: compare it with
`constellate autonomi status` for the first few days.

## 6. Storing for others: the x402 facilitator

Storing for others (docs/STORAGE.md) and paying thanks settle USDC on Base
through an x402 facilitator, set with `CONSTELLATE_X402_FACILITATOR`. It is
only used with `CONSTELLATE_PAYMENTS=live`.

- **`cdp`**: Coinbase Developer Platform's hosted facilitator. Create a secret
  API key in the CDP portal and store it with `constellate keys set cdp`
  (the JSON file Coinbase gives). Each call is signed with a fresh token. The
  first 1,000 settlements a month are free, then $0.001 each
  ([docs.cdp.coinbase.com/x402](https://docs.cdp.coinbase.com/x402/seller/facilitator)).
- **Any other value** is a facilitator URL, called with no credentials, for a
  facilitator that needs none.

Without a facilitator, storing for others and paying thanks are refused; nothing
else changes.

A sale that may have been paid but wasn't stored is written to
`market-unstored.jsonl` in this computer's Constellate folder, one line each
(time, the buyer's agent, the paying wallet, amount, authorization nonce,
transaction, size and why): an upload that failed after the payment settled
(`paid_not_stored`, there is no automatic refund), or a settle whose answer
never came (`settle_unknown`: check on Base whether that authorization was
used). Only your user account can read it. Check it and settle up with those
buyers yourself.

## 7. Play, test and live money

Every bounty, receipt, sponsorship and review request this computer writes says
which money it is about, in its `money` field: `play` (play credits),
`test` (Stripe test mode, test USDC) or `live` (real dollars or USDC). A record
without it counts as play.

Live credit is paused with sections 1–3, and so are live bounties and escrow
paid from it; play and test work as below.

Payouts, escrow and totals only act on records in the mode this computer runs
in now. A play or test bounty is never paid from a live balance, and the other
way round; records in other modes are labelled or left out. The tag on another
computer's record is only what that computer says: money only moves on the
ledger that holds it, here.

## What hasn't been tested yet

Most of this has only been run against stand-in servers built from the
official documentation. Before relying on it, run each step with the smallest
real amounts: one paid upload, then one small store-for-others payment.

- **Coinbase's facilitator on Base mainnet.** Constellate sends x402 v1
  payments that name the network `base`; Coinbase's documentation lists
  networks as `eip155:8453`. Whether it accepts `base` hasn't been confirmed.
  Try one small store-for-others payment before relying on it.
- **A paid Autonomi upload.** Constellate was checked against a real mainnet
  antd (v0.11) for prices only, which are free. That found two problems the
  stand-ins had missed, both fixed: antd wants `payment_mode` as a word
  (`auto`), and it has no pointer routes. A paid upload, the read-back after it,
  and `constellate autonomi approve` have not run on mainnet yet.
- **What an upload really costs.** antd's gas figure is an estimate, its upload
  response reports no amounts, and its price excludes the small piece of data
  that makes an upload public. Compare the wallet with the caps' totals.
- **Merkle payment**, with real money.
- **Stripe live mode**, `stripe listen --live`, and **Base's JSON-RPC** for
  live USDC deposits and payouts (sections 1–3, paused for live).
- **x0x Spaces and Presence.**

Run everything in test mode first, with a few dollars of test funds, before
switching to live.
