# Winter Edit — Bergen County business outreach

Draft copy for the first DreamersJoy campaign. Nothing here has been sent.
Paste the chosen subject and body into **Campaigns → Winter Edit** in the CRM.

The studio name, postal address and unsubscribe link are appended by the
sender automatically — do not write them into the body.

---

## Placeholders

| Placeholder | Becomes |
|---|---|
| `{{greeting}}` | `Hi Tara,` when the email is confidently that person's, `Hello,` when it is a shared inbox |
| `{{company}}` | The business name, or `your team` if we don't have one |

108 of the 147 addresses on the list resolve to a named person; the other 39
are shared inboxes (`info@`, `office@`) and will read `Hello,`. That is
deliberate — greeting the wrong person by name is worse than a neutral
opening. Where a chamber directory listed someone's name and their address
side by side we greet them by name even if the address is a plain Gmail one,
because the person published the pairing themselves. Where we found the
address on the business's own website we only greet by name when the address
itself carries that name, so a colleague's inbox is never greeted as the
owner.

---

## Which address this sends from

Campaigns go out from a **separate sending subdomain**, not from
`hello@dreamersjoystudio.com`.

| | Address | Why |
|---|---|---|
| **From** | `studio@mail.dreamersjoystudio.com` | Carries the sending reputation. If a run of cold email gets marked as spam, the damage lands here. |
| **Reply-To** | `hello@dreamersjoystudio.com` | Where answers arrive. Replies are ordinary inbound mail and carry no reputation risk at all. |

The important part: a mailbox gets filtered because of the domain that
**signs and sends** the message, not the domain in Reply-To. A second mailbox
on `dreamersjoystudio.com` — `studio@`, `flowers@`, anything — would share
reputation with `hello@`, so it would protect nothing. Order confirmations
and client email keep flowing from the main domain while the campaign runs on
its own subdomain, and the two reputations stay separate.

The sender refuses to send from any address containing `noreply@` or
`no-reply@`. Cold outreach from a no-reply address reads as bulk mail and
gives a prospect nowhere to answer.

### Setup required before the first send

1. In Resend → Domains, add **`mail.dreamersjoystudio.com`** and publish the
   DKIM, SPF and DMARC records it gives you on the DNS for
   `dreamersjoystudio.com`.
2. Wait for Resend to show the subdomain **Verified**. This can take a few
   hours; it is not instant.
3. In Vercel, set:
   - `CAMPAIGN_FROM_EMAIL` = `studio@mail.dreamersjoystudio.com`
   - `CAMPAIGN_REPLY_TO` = `hello@dreamersjoystudio.com`
   - `CAMPAIGN_POSTAL_ADDRESS` = the mailing address for the footer
4. Make sure replies to `hello@` actually reach an inbox you read.

Until step 1–2 finish, there is no verified subdomain to send from. Setting
`CAMPAIGN_FROM_EMAIL` to an unverified domain makes Resend reject the send
outright, so the schedule below cannot start before the subdomain verifies.

### Why `CAMPAIGN_POSTAL_ADDRESS` is mandatory

CAN-SPAM requires every commercial email to carry a valid physical postal
address. The sender returns a 503 and sends nothing if the variable is unset
— it will not quietly fall back to "Wyckoff, NJ", which is not an address. A
PO box registered to the business satisfies the law and keeps the home
address off 147 strangers' screens.

---

## Subject line

**Recommended**

> Fresh flowers for your reception area — a studio here in Wyckoff

Alternatives, if you'd rather test one:

- Winter arrangements for your office, from a Wyckoff studio
- A floral studio down the road from you

Avoid anything that reads like a promotion ("50% off!", "Don't miss out") —
it is both off-brand and the fastest way into a spam folder.

---

## Body

```
{{greeting}}

My name is Sarah De Jesus and I run DreamersJoy Floral Studio, a small floral
design studio here in Wyckoff. I design arrangements for homes and for
businesses nearby — reception desks, waiting rooms, consultation rooms, and
flowers given as gifts to clients.

I have just released my Winter Edit: four palettes built around flowers that
are genuinely in season between now and the end of March, rather than
whatever can be shipped in. Centrepieces run from $95 for a petite
arrangement to $245 for a statement piece, and I make hand-tied bouquets at
$115, which clients tend to use as thank-you and closing gifts.

If fresh flowers in your reception area are something you have considered, I
would be glad to send you the Winter Edit to look through, or to stop in with
a small sample arrangement if that is easier.

You can see this season's work at dreamersjoystudio.com/winter-edit.

Either way, it is a pleasure to be in business alongside you.

Warm regards,

Sarah De Jesus
Founder, DreamersJoy Floral Studio
Wyckoff, New Jersey
(551) 465-5200
dreamersjoystudio.com
```

---

## Notes on the copy

**Why it is written this way.** You said you prefer to be a little formal with
people you don't know, so there is no first-name familiarity, no exclamation
marks and no "quick question" opener. It introduces you, says what you make,
gives real prices, and makes one small ask.

**Prices are named on purpose.** A business deciding whether to put flowers on
a reception desk wants to know whether it is a $95 or a $400 decision. Naming
it filters out the people who were never going to buy and saves you the
back-and-forth.

**"In season rather than shipped in" is your actual differentiator** against a
wire-service florist, and it is the one line a competitor cannot copy
honestly.

**The sample-arrangement offer is deliberately conditional.** You control who
takes it up — don't promise one to all 55 at once.

**It does not promise a weekly subscription.** You weren't sure about January
availability, so the ask is for a conversation, not a standing order you
might have to staff while travelling.

---

## Suggested send order

Send in small batches, not one blast. The same domain sends your order
confirmations, so a reputation problem here breaks those too.

| Day | Batch | Who |
|---|---|---|
| Mon 22 Dec | 16 | Tier A — real estate, salons/med spas, dental, interior design, the event planner |
| Wed 24 Dec | — | *skip — Christmas Eve* |
| Fri 27 Dec | 20 | Tier B — medical/therapy practices |
| Mon 29 Dec | 19 | Tier B — law, finance/CPA, gifts/jewelry, vets |
| Jan, weekly | 20/wk | Tier C, if the first three batches land well |

Two local florists (Flowers by Joan, Rohsler's) are on the master list tagged
**Tier X** and must not be emailed a floral pitch. They are already excluded
from the A/B send list.

---

## Follow-up

Don't send a second email to anyone who hasn't replied until at least a week
has passed, and send at most one. A single, short follow-up:

```
{{greeting}}

I wrote last week about flowers for your reception area. I know this time of
year is busy, so I will leave it here — but if you would like to see the
Winter Edit, or talk about flowers for the spring, I am a phone call away.

Warm regards,

Sarah De Jesus
DreamersJoy Floral Studio
(551) 465-5200
```
