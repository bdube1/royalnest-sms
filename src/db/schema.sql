-- Royal Nest Student Records System — Schema
-- Mirrors the confirmed build spec: Students, Applications (intake),
-- Documents, Notes, Siblings, Users/Roles, and the Audit Trail.
-- Fees, Progress Reports, Attendance, and the Parent Portal are
-- Stage 2-4 and will extend this schema when we get there.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------- Users & Roles ----------
CREATE TABLE IF NOT EXISTS users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email         VARCHAR(191) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    display_name  VARCHAR(191) NOT NULL,
    role          VARCHAR(30)  NOT NULL DEFAULT 'office_staff'
                  CHECK (role IN ('admin', 'office_staff', 'teacher')),
    assigned_class VARCHAR(100),          -- only meaningful for role = 'teacher'
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Account security: failed login tracking (for lockout), and a
-- password reset token (for "forgot password"). Added as nullable/
-- defaulted columns so they're safe to add to a database that
-- already has real user accounts in it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token VARCHAR(255);
ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_expires TIMESTAMPTZ;

-- ---------- Applications (intake from the public website) ----------
CREATE TABLE IF NOT EXISTS applications (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reference             VARCHAR(20) UNIQUE NOT NULL,
    child_full_name       VARCHAR(191) NOT NULL,
    child_dob             VARCHAR(20),
    child_gender          VARCHAR(10)  CHECK (child_gender IN ('Female', 'Male')),
    child_nationality     VARCHAR(100),
    child_home_language   VARCHAR(100),
    child_allergies       TEXT,
    start_date            VARCHAR(20),
    preferred_class       VARCHAR(100),
    attendance_type       VARCHAR(30)  CHECK (attendance_type IN ('Full Day', 'Half Day - Morning', 'Half Day - Afternoon')),
    how_heard             VARCHAR(100),
    parent_full_name      VARCHAR(191),
    parent_relationship   VARCHAR(20)  CHECK (parent_relationship IN ('Mother', 'Father', 'Legal Guardian')),
    parent_phone          VARCHAR(30),
    parent_email          VARCHAR(191),
    parent_address        TEXT,
    status                VARCHAR(20)  NOT NULL DEFAULT 'New'
                           CHECK (status IN ('New', 'Reviewed', 'Accepted', 'Waitlisted')),
    enrolled_student_id   UUID,          -- set once "Enrol as Student" has run; NULL until then
    source                VARCHAR(20)  NOT NULL DEFAULT 'website',
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS application_documents (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
    label          VARCHAR(100) NOT NULL,   -- 'Birth Certificate' | 'Vaccination Record' | 'Child Photo'
    file_path      VARCHAR(500) NOT NULL,   -- server-side storage path, never web-accessible directly
    uploaded_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- Students ----------
CREATE TABLE IF NOT EXISTS students (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_number        VARCHAR(20) UNIQUE,
    full_name             VARCHAR(191) NOT NULL,
    dob                   VARCHAR(20),
    gender                VARCHAR(10)  CHECK (gender IN ('Female', 'Male')),
    nationality            VARCHAR(100),
    home_language         VARCHAR(100),
    allergies             TEXT,
    start_date            VARCHAR(20),
    class                 VARCHAR(100),
    attendance_type       VARCHAR(30)  CHECK (attendance_type IN ('Full Day', 'Half Day - Morning', 'Half Day - Afternoon')),
    how_heard             VARCHAR(100),
    parent_full_name      VARCHAR(191),
    parent_relationship   VARCHAR(20)  CHECK (parent_relationship IN ('Mother', 'Father', 'Legal Guardian')),
    parent_phone          VARCHAR(30),
    parent_email          VARCHAR(191),
    parent_address        TEXT,
    status                VARCHAR(20)  NOT NULL DEFAULT 'Active'
                           CHECK (status IN ('Active', 'Withdrawn', 'Graduated')),
    source_application_id UUID REFERENCES applications(id),
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'fk_applications_enrolled_student'
    ) THEN
        ALTER TABLE applications
            ADD CONSTRAINT fk_applications_enrolled_student
            FOREIGN KEY (enrolled_student_id) REFERENCES students(id);
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS student_documents (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id  UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    label       VARCHAR(100) NOT NULL,
    file_path   VARCHAR(500) NOT NULL,
    uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS student_notes (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id  UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    author_id   UUID REFERENCES users(id),
    author_name VARCHAR(191) NOT NULL,
    note_text   TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Sibling links stored as a simple pair table; a link is always
-- inserted both directions at write time (see the API layer), so a
-- read never needs to check both columns.
CREATE TABLE IF NOT EXISTS student_siblings (
    student_id  UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    sibling_id  UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    PRIMARY KEY (student_id, sibling_id),
    CHECK (student_id <> sibling_id)
);

-- ---------- Audit Trail (append-only, no update/delete path exists in the API) ----------
CREATE TABLE IF NOT EXISTS audit_log (
    id            BIGSERIAL PRIMARY KEY,
    logged_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    user_id       UUID,
    user_name     VARCHAR(191) NOT NULL,
    action        VARCHAR(20)  NOT NULL,   -- create | update | delete | status_change | login
    object_type   VARCHAR(40)  NOT NULL,   -- student | application | user | ...
    object_id     UUID,
    object_label  VARCHAR(191) NOT NULL,
    changes       JSONB,
    ip_address    VARCHAR(45)
);

CREATE INDEX IF NOT EXISTS idx_audit_object ON audit_log (object_type, object_id);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log (user_id);
CREATE INDEX IF NOT EXISTS idx_audit_date ON audit_log (logged_at);

CREATE INDEX IF NOT EXISTS idx_students_status ON students (status);
CREATE INDEX IF NOT EXISTS idx_students_class ON students (class);
CREATE INDEX IF NOT EXISTS idx_applications_status ON applications (status);

-- Student Number: assigned once, on creation, never reused, never
-- changed. Format R + 2-digit enrolment year + sequential number
-- (e.g. R260001) - added as a nullable column first so it can be
-- backfilled for any students that already exist without breaking.
ALTER TABLE students ADD COLUMN IF NOT EXISTS student_number VARCHAR(20) UNIQUE;

-- ---------- Stage 2: Fees & Billing ----------
-- A fee structure is a reusable template ("Nursery, Term 1 2026,
-- Tuition, $150") - creating an invoice for a student pulls in the
-- matching structure's line items automatically, but an invoice's own
-- line items are then independent, so editing a structure later never
-- silently changes an invoice that's already been issued.
CREATE TABLE IF NOT EXISTS fee_structures (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    class      VARCHAR(100) NOT NULL,
    term       VARCHAR(50)  NOT NULL,
    item_name  VARCHAR(191) NOT NULL,
    amount     NUMERIC(10,2) NOT NULL CHECK (amount >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A due date per fee structure item, so an invoice generated from it
-- carries a real due date through to the student, instead of every
-- invoice needing its due date set by hand. This has to come after
-- the CREATE TABLE above, not before it - altering a table that
-- doesn't exist yet fails, and in a multi-statement script sent as a
-- single batch, that failure silently rolls back every statement
-- that ran earlier in the same batch too, including the CREATE TABLE
-- itself. (This is exactly the bug that shipped once already - fixed
-- here, and migrate.js now also runs statement-by-statement instead
-- of as one batch, so a single bad statement can never again undo
-- everything that came before it.)
ALTER TABLE fee_structures ADD COLUMN IF NOT EXISTS due_date DATE;

CREATE TABLE IF NOT EXISTS invoices (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id      UUID NOT NULL REFERENCES students(id),
    invoice_number  VARCHAR(30) UNIQUE NOT NULL,
    term            VARCHAR(50) NOT NULL,
    due_date        DATE,
    status          VARCHAR(20) NOT NULL DEFAULT 'Unpaid'
                    CHECK (status IN ('Unpaid', 'Partially Paid', 'Paid', 'Cancelled')),
    created_by_id   UUID REFERENCES users(id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS invoice_line_items (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id   UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
    description  VARCHAR(191) NOT NULL,
    amount       NUMERIC(10,2) NOT NULL CHECK (amount >= 0)
);

CREATE TABLE IF NOT EXISTS payments (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id       UUID NOT NULL REFERENCES invoices(id),
    receipt_number   VARCHAR(30) UNIQUE NOT NULL,
    amount           NUMERIC(10,2) NOT NULL CHECK (amount > 0),
    method           VARCHAR(30) NOT NULL
                     CHECK (method IN ('Cash', 'EcoCash / Mobile Money', 'Bank Transfer', 'Card')),
    paid_at          DATE NOT NULL DEFAULT CURRENT_DATE,
    recorded_by_id   UUID REFERENCES users(id),
    recorded_by_name VARCHAR(191) NOT NULL,
    notes            TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_invoices_student ON invoices (student_id);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices (status);
CREATE INDEX IF NOT EXISTS idx_invoice_line_items_invoice ON invoice_line_items (invoice_id);
CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments (invoice_id);
CREATE INDEX IF NOT EXISTS idx_fee_structures_class_term ON fee_structures (class, term);

-- ---------- Stage 3: Progress Reports & Attendance ----------
-- A progress report is drafted by a teacher for their own class, then
-- released by an administrator before a parent could ever see it
-- (matching the confirmed spec's release-gate). Kept as one simple
-- template - developmental milestones and a comment - not a
-- customisable report builder.
CREATE TABLE IF NOT EXISTS progress_reports (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id      UUID NOT NULL REFERENCES students(id),
    term            VARCHAR(50) NOT NULL,
    social_skills   TEXT,
    motor_skills    TEXT,
    language_skills TEXT,
    teacher_comment TEXT,
    status          VARCHAR(20) NOT NULL DEFAULT 'Draft'
                    CHECK (status IN ('Draft', 'Released')),
    written_by_id   UUID REFERENCES users(id),
    written_by_name VARCHAR(191) NOT NULL,
    released_by_id  UUID REFERENCES users(id),
    released_by_name VARCHAR(191),
    released_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (student_id, term)
);

-- A daily present/absent register per class. One row per student per
-- day - simple, not biometric or time-stamped check-in/out, matching
-- the confirmed "basic" scope for this stage.
CREATE TABLE IF NOT EXISTS attendance_records (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id    UUID NOT NULL REFERENCES students(id),
    class         VARCHAR(100) NOT NULL,
    date          DATE NOT NULL,
    status        VARCHAR(20) NOT NULL CHECK (status IN ('Present', 'Absent')),
    recorded_by_id   UUID REFERENCES users(id),
    recorded_by_name VARCHAR(191) NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (student_id, date)
);

CREATE INDEX IF NOT EXISTS idx_progress_reports_student ON progress_reports (student_id);
CREATE INDEX IF NOT EXISTS idx_progress_reports_status ON progress_reports (status);
CREATE INDEX IF NOT EXISTS idx_attendance_student ON attendance_records (student_id);
CREATE INDEX IF NOT EXISTS idx_attendance_class_date ON attendance_records (class, date);

-- ---------- Academic Years, Terms, Classes ----------
-- Previously a hardcoded list in the code; now real, editable data,
-- so new terms and classes appear in every dropdown the moment
-- they're created, with no code change needed.
CREATE TABLE IF NOT EXISTS academic_years (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    year       INTEGER NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS terms (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    academic_year_id UUID NOT NULL REFERENCES academic_years(id) ON DELETE CASCADE,
    name             VARCHAR(20) NOT NULL,
    label            VARCHAR(50) NOT NULL,
    start_date       DATE,
    end_date         DATE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (academic_year_id, name)
);

CREATE TABLE IF NOT EXISTS classes (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name           VARCHAR(100) NOT NULL UNIQUE,
    display_order  INTEGER NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_terms_academic_year ON terms (academic_year_id);

-- A teacher can be assigned to more than one class - replaces the old
-- single assigned_class column on users (kept for now, just unused
-- going forward, so nothing that already reads it breaks).
CREATE TABLE IF NOT EXISTS teacher_classes (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    class   VARCHAR(100) NOT NULL,
    PRIMARY KEY (user_id, class)
);

-- ---------- Parents ----------
-- A real, standalone entity rather than duplicated text on every
-- student row - this is what lets two siblings share exactly one
-- parent record (and, later, one parent portal login) instead of
-- silently creating a second account for the same family. password
-- fields are here now, unused, so the eventual Parent Portal doesn't
-- need its own separate migration later.
CREATE TABLE IF NOT EXISTS parents (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name     VARCHAR(191) NOT NULL,
    email         VARCHAR(191) UNIQUE,
    phone         VARCHAR(30),
    relationship  VARCHAR(20),
    password_hash VARCHAR(255),
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE students ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES parents(id);
CREATE INDEX IF NOT EXISTS idx_students_parent ON students (parent_id);

-- Parent Portal account security: a reset/invite token, failed-login
-- tracking, and lockout - the exact same protections staff accounts
-- already have, since these accounts hold the same kind of access
-- risk (a real login to real children's records).
ALTER TABLE parents ADD COLUMN IF NOT EXISTS reset_token VARCHAR(255);
ALTER TABLE parents ADD COLUMN IF NOT EXISTS reset_token_expires TIMESTAMPTZ;
ALTER TABLE parents ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE parents ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;

-- Starter data: the three classes already in use, and 2026's terms
-- seeded with the exact dates already published on the website's
-- footer (Contact & Settings > Term Dates), so the two start aligned.
-- These are two separate systems though - editing a term here does
-- not automatically update the website, and vice versa; whichever
-- changes first, update the other by hand to keep them matching.
INSERT INTO classes (name, display_order)
    VALUES ('Baby Room', 1), ('Nursery', 2), ('ECD', 3)
    ON CONFLICT (name) DO NOTHING;

INSERT INTO academic_years (year) VALUES (2026) ON CONFLICT (year) DO NOTHING;

INSERT INTO terms (academic_year_id, name, label, start_date, end_date)
    SELECT id, 'Term 1', 'Term 1, 2026', '2026-01-13', '2026-04-01' FROM academic_years WHERE year = 2026
    ON CONFLICT (academic_year_id, name) DO NOTHING;
INSERT INTO terms (academic_year_id, name, label, start_date, end_date)
    SELECT id, 'Term 2', 'Term 2, 2026', '2026-05-12', '2026-08-06' FROM academic_years WHERE year = 2026
    ON CONFLICT (academic_year_id, name) DO NOTHING;
INSERT INTO terms (academic_year_id, name, label, start_date, end_date)
    SELECT id, 'Term 3', 'Term 3, 2026', '2026-09-08', '2026-12-03' FROM academic_years WHERE year = 2026
    ON CONFLICT (academic_year_id, name) DO NOTHING;

-- ---------- Ledger: one source of truth for every balance ----------
-- "Balance brought forward" lines used to be added to a new term's
-- invoice while the old invoice stayed unpaid too, so the same money
-- was owed twice. Those lines are now kept only as information and
-- never counted; a student's balance is simply every charge minus
-- every payment, and invoice statuses come from applying payments to
-- the oldest invoice first.
ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS is_carry_forward BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE invoice_line_items SET is_carry_forward = TRUE
    WHERE description = 'Balance brought forward from previous term' AND is_carry_forward = FALSE;

-- Corrections: a payment recorded by mistake is voided (kept, with who
-- and why), and an invoice issued by mistake is cancelled.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS voided_by_name VARCHAR(191);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS void_reason TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_reason TEXT;

CREATE OR REPLACE VIEW ledger_charges AS
    SELECT ili.id, ili.invoice_id, i.student_id, ili.description, ili.amount,
           i.created_at AS posted_at, i.invoice_number, i.term
    FROM invoice_line_items ili JOIN invoices i ON i.id = ili.invoice_id
    WHERE i.status <> 'Cancelled' AND NOT ili.is_carry_forward;

CREATE OR REPLACE VIEW ledger_payments AS
    SELECT p.id, p.invoice_id, i.student_id, p.receipt_number, p.amount, p.method, p.paid_at,
           p.recorded_by_name, p.notes, p.created_at, i.invoice_number, i.term
    FROM payments p JOIN invoices i ON i.id = p.invoice_id
    WHERE i.status <> 'Cancelled' AND p.voided_at IS NULL;

-- ---------- Roles and privileges ----------
-- Roles are created by an administrator and given privileges from a
-- fixed list (see src/services/permissions.js). The three original
-- roles stay, with the same access they always had, under the same
-- keys, so every existing account keeps working unchanged.
CREATE TABLE IF NOT EXISTS roles (
    key                VARCHAR(50) PRIMARY KEY,
    name               VARCHAR(100) NOT NULL,
    description        TEXT,
    is_admin           BOOLEAN NOT NULL DEFAULT FALSE,  -- every privilege, now and in future
    limited_to_classes BOOLEAN NOT NULL DEFAULT FALSE,  -- only the classes assigned to the user
    is_system          BOOLEAN NOT NULL DEFAULT FALSE,  -- cannot be deleted
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS role_permissions (
    role_key   VARCHAR(50) NOT NULL REFERENCES roles(key) ON DELETE CASCADE,
    permission VARCHAR(60) NOT NULL,
    PRIMARY KEY (role_key, permission)
);

INSERT INTO roles (key, name, description, is_admin, limited_to_classes, is_system) VALUES
    ('admin', 'Administrator', 'Everything, including users, roles and settings', TRUE, FALSE, TRUE),
    ('office_staff', 'Office Staff', 'Students, parents, applications, fees and reports', FALSE, FALSE, TRUE),
    ('teacher', 'Teacher', 'Attendance and progress reports for their own classes', FALSE, TRUE, TRUE)
    ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_key, permission)
    SELECT 'office_staff', p FROM unnest(ARRAY['students.view','students.edit','parents.manage','applications.view','applications.manage','fees.view','fees.invoice','fees.payment','reports.view']) AS p
    WHERE NOT EXISTS (SELECT 1 FROM role_permissions WHERE role_key = 'office_staff')
    ON CONFLICT DO NOTHING;
INSERT INTO role_permissions (role_key, permission)
    SELECT 'teacher', p FROM unnest(ARRAY['attendance.record','progress.write']) AS p
    WHERE NOT EXISTS (SELECT 1 FROM role_permissions WHERE role_key = 'teacher')
    ON CONFLICT DO NOTHING;

-- A user's role is any role in the table above, not only the original three.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_role_fk') THEN
        ALTER TABLE users ADD CONSTRAINT users_role_fk FOREIGN KEY (role) REFERENCES roles(key) ON UPDATE CASCADE;
    END IF;
END $$;
