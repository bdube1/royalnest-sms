# Royal Nest SMS — Deployment Guide

A standalone system — no WordPress, no PHP. Your WordPress site becomes
purely the public intake point; this holds and manages all student
records, independent of what any given school's website runs on.

## What's built so far

**Stage 1 — Students**, **Stage 2 — Fees & Billing**, and **Stage 3 —
Progress Reports & Attendance** are all complete and tested.

## What's actually been tested

Every piece below was run against a real PostgreSQL database and a
real running server, with real HTTP requests — not just written and
assumed to work:

**Stage 1:** login, the public intake API (locked behind an API key,
tested with real file uploads), the full Accept → Enrol workflow
(blocked too early, works once Accepted, never duplicates), every
field and document carrying across correctly, directory search/filter,
notes, bidirectional sibling linking, document upload on manual add
(a real bug — the upload field existed but silently saved nothing;
fixed and re-tested), and role-based access genuinely blocking a
Teacher from Students and the Audit Trail.

**Stage 2:** creating fee structures and confirming the "pull items"
lookup returns the right data; creating a real invoice; recording a
partial payment and confirming the balance and status update
correctly (Unpaid → Partially Paid); recording the remaining balance
and confirming it moves to Paid and the payment form correctly
disappears; a student with two invoices (one paid, one not) showing
the *correct combined balance*, not double-counted or zeroed out;
the Arrears list correctly showing only students who actually owe
money; and the PDF statement — verified as an actual valid PDF file
(not just "the route didn't crash"), with every number in it checked
against the database afterward.

Also fixed along the way: a genuine security issue (Multer 1.x has
known vulnerabilities, patched only in 2.x — upgraded, then re-tested
both upload paths to make sure nothing silently broke), a moderate
`qs` vulnerability pulled in transitively through Express, and a
migration idempotency bug (running the schema twice used to fail;
now proven safe to re-run).

**Also fixed since then:** a real bug where a session for a deleted or
reset user account would crash the app instead of logging out cleanly
— and, while fixing it, closed a genuine security gap where
deactivating a staff account had no effect on a session they already
held until it naturally expired up to 8 hours later. Tested directly:
deactivated a live test account without logging them out, confirmed
their very next request was blocked immediately. Also fixed a
statement-ordering bug in the schema file that could cause the
migration to silently roll back tables it had already created earlier
in the same run — the migration now runs one statement at a time
specifically so that can never happen again, and a bug in the record
history display where every column not explicitly part of an edit
(id, timestamps, student number) was incorrectly showing up as if it
had changed to blank on every single save.

**Stage 3:** Progress Reports (drafted by a teacher for their own
class only, released by an admin — tested that a teacher genuinely
cannot release their own report, and genuinely cannot edit one after
release) and Attendance (a daily present/absent register per class,
tested that a teacher cannot mark attendance for a class that isn't
theirs, even by submitting the request directly rather than clicking
through the menu).

**Since then:** Academic Years, Terms, and Classes are now real,
admin-managed data (Academic Setup, admin-only) instead of a hardcoded
list in the code — tested that a newly created class or term appears
in every dropdown immediately, no restart or code change needed.
2026's terms were seeded with the exact dates already published on
your website's footer, so the two start in sync — note these remain
two separate systems, so a date changed in one place needs updating
in the other by hand to stay aligned.

Account security, fully tested end to end: self-service password
change, "remember me" (confirmed it produces a genuinely ~30-day
session, not just a cosmetic checkbox), a real 3-strikes lockout
(tested with three actual wrong-password attempts, confirmed the
correct password is still rejected while locked, confirmed an admin's
"Unlock" button genuinely restores access), and a full forgot-password
flow — tested that a real account and a completely fake email address
get byte-identical responses (so the form can never be used to
discover who has an account), that the reset link actually changes
the password, that the old password stops working immediately after,
and that the same reset link cannot be reused a second time. A new
Users admin page lets an admin create staff accounts, assign a
teacher's class, unlock a locked account, or reset anyone's password
directly.

**Not built yet:** the Parent Portal (Stage 4). Deliberately held
back rather than bundled in alongside everything above — it's the
highest-risk piece in the whole system, since it's the one part where
real families get logins to real children's data, and it deserves its
own dedicated pass rather than being rushed in on top of an already
large batch of changes.

**Since then:** receipt numbers are now genuinely sequential
(REC-100001, REC-100002, ...), each downloadable as its own PDF and
listed directly on the student's own record. The Statement of Account
was rebuilt to match a proper running-ledger format (Date / Reference
/ Description / Debit / Credit / Balance, opening and closing balance,
PAID IN FULL / BALANCE DUE) — visual inspection during testing caught
and fixed two real bugs (a same-day charge and payment sorting in the
wrong order, and a badly garbled totals section) before this shipped.
Also found and fixed a genuine crash: creating a student with no
parent details at all used to hard-fail the whole request. The
Parents page now shows Relationship, Children (by name), Status, and
Edit/Deactivate actions — Reset Password is deliberately not there
yet, since it wouldn't do anything without the Parent Portal's login
system to reset access to.

**The Statement was rebuilt a second time** after real feedback
against an uploaded sample - every date format, dash character, and
totals line was hand-matched to the sample exactly rather than
approximated with locale defaults, which is what had made it look
wrong the first time. Verified visually against three real scenarios
including the exact "no transactions yet" case that first prompted
the complaint.

**Stage 4 — Parent Portal: now built and tested.** Completely
separate authentication from staff (own cookie, own session, same
lockout and reset-link security as staff accounts). The single most
important thing about this module was tested directly, not assumed:
logged in as one parent and attempted to open another family's child
by ID, by statement link, and by receipt link - all three correctly
blocked with a 403 and zero data leakage, while that same parent's
own child worked normally throughout. Also confirmed a released
progress report shows to a parent while a draft from the same student
does not, and that staff and parent sessions can never reach each
other's areas of the site (tested in both directions).

A real, serious bug was found and fixed while testing this: saving a
parent's details from an incomplete request used to silently wipe
their email, phone, and relationship to blank instead of leaving them
untouched - now every field correctly preserves its existing value
unless a new one is actually provided.

An admin can send (or resend) a Parent Portal invite from a parent's
own page, which emails a "set your password" link - the same
mechanism used for a forgotten password, since first-time setup and
resetting a forgotten password are the same action.

**Since then, all tested end to end against the real database:**

- Multi-class teacher assignment (a teacher can now be assigned to
  more than one class) — tested that a teacher assigned to two
  classes can genuinely access both and is still correctly blocked
  from a third they weren't assigned to.
- Edit User, including a proper email-collision guard.
- Parents are now a real, first-class entity, not just text fields
  copied onto every student. The important part — tested directly,
  twice: create two students with the same parent email and you get
  exactly one parent record with both children linked, not two
  duplicate accounts. Confirmed this holds true both for manually
  added students and for students enrolled from a website
  application.
- A full Dashboard, now the landing page after login. Role-scoped —
  staff see school-wide numbers, a teacher sees only their own
  classes. Every figure was cross-checked directly against the
  database, including catching and correctly diagnosing a false
  alarm along the way (a discrepancy that turned out to be a bug in
  my own verification query, not the actual code).
- Five reports (Students, Applications, Outstanding Balances,
  Attendance, Users), each with real filters, each exportable as
  CSV, Excel, or PDF. Every filter was checked against a direct
  database count, and every export format was opened and verified
  properly — not just "the request returned 200" — including
  catching and fixing a real PDF layout bug where a long name
  wrapping onto two lines would visually overlap the row below it.

## Step 1: Get the code onto your DigitalOcean droplet

From your own computer, upload the whole `royalnest-sms` folder to
your server:

```bash
scp -r royalnest-sms root@157.230.183.222:/opt/royalnest-sms
```

## Step 2: SSH into your server

```bash
ssh root@157.230.183.222
cd /opt/royalnest-sms
```

## Step 3: Create your production secrets

```bash
cp .env.example .env
nano .env
```

Fill in three values. Generate strong random ones with:

```bash
openssl rand -base64 32   # run this three times, once per value
```

Paste one result each into `DB_PASSWORD`, `JWT_SECRET`, and
`INTAKE_API_KEY`. Save and exit (Ctrl+O, Enter, Ctrl+X in nano).

## Step 4: Build and start

```bash
docker compose up -d --build
```

First run downloads the Node and PostgreSQL base images and builds
the app — give it a few minutes. Check both containers came up clean:

```bash
docker compose ps
docker compose logs app
```

You're looking for `Royal Nest SMS listening on port 3000` in the log,
and both containers showing `Up`.

## Step 5: Create the first admin account

```bash
docker compose exec app node src/db/seed-admin.js "your-real-email@royalnest.co.zw" "a-strong-password" "Your Name"
```

## Step 6: Visit it

```
http://157.230.183.222:3000
```

## Upgrading later

```bash
git pull
docker compose up -d --build
```

The container brings the database up to date every time it starts
(`node src/db/migrate.js`, then the app), so there is no separate
migrate step. Every statement in the schema only adds what's missing;
it never drops anything that already exists, so it is safe to run on a
server with real data, any number of times.

## Roles and privileges

Administration → Roles & Privileges. A role is a set of privileges
(view students, record payments, release progress reports, …); give a
user a role on the Users page. The three original roles (Administrator,
Office Staff, Teacher) stay with the access they always had.
"Only the classes assigned to each user" limits a role to the classes
ticked against each user, the way teachers work. The Administrator role
always has every privilege, and the system will not let the last active
administrator be demoted or deactivated.

## Fees: how balances work

A child's balance is every invoice charge minus every payment. Payments
settle the oldest invoice first, which is what sets each invoice's
Paid / Partially Paid / Unpaid status. Unpaid balances are not copied
onto the next term's invoice (that used to count them twice; old
"Balance brought forward" lines are now kept only for the record).
A payment recorded by mistake is voided with a reason, and an invoice
issued by mistake is cancelled; both stay on record and stop counting.

Reports → Fee Statement finds a child by name, student number or
parent's name and shows debits, credits and a running balance for any
date range, with PDF, Excel and CSV downloads.

## Step 7 (once you're ready to go live for real): put a domain and HTTPS in front of it

Running on a bare IP and port 3000 is fine for testing, but before
real families' data touches this, it needs a proper domain
(e.g. `sms.royalnest.co.zw`) and HTTPS via Nginx + Let's Encrypt. Tell
me when you're ready for this and I'll walk you through it directly.

## Setting up real password-reset emails (optional)

Without this, "Forgot Password" still works completely — the reset
link is generated correctly and logged to `docker compose logs app`
so you can copy it out manually. To have it actually email the link:

1. Get SMTP credentials from any provider (Gmail, SendGrid, Mailgun,
   or your own hosting's mail server usually has one).
2. Add `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, and
   `SMTP_FROM` to your `.env` file.
3. Restart: `docker compose up -d --build`

## Getting a parent set up with Portal access

Parent accounts are created automatically alongside a student, but
have no password until you send them an invite:

1. **Royal Nest ▸ Parents** → open the parent's record.
2. Click **Send Portal Invite**. This emails them a "set your
   password" link (or, until SMTP is configured, logs the link to
   `docker compose logs app` for you to send manually).
3. They set their password and can log in at
   `http://157.230.183.222:3000/parent/login` from then on - a
   completely separate login page from the staff one, on purpose.

## Connecting the WordPress Apply form (the intake bridge)

Not built yet — the WordPress theme's Apply form still saves directly
into WordPress. The next piece is changing it to send the same fields
to this system's `/api/applications` endpoint instead, using the
`INTAKE_API_KEY` from Step 3 as a header.

## Day-to-day operations

```bash
docker compose logs app          # view live application logs
docker compose down              # stop everything (keeps your data)
docker compose up -d             # start it again
docker compose up -d --build     # rebuild after I send you code updates
```

**Never run `docker compose down -v`** on the production server once
real data is in it — the `-v` flag deletes the database volume
permanently. That flag is only safe during local testing on your own
machine.

