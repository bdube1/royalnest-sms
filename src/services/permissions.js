/**
 * Every privilege a role can be given. Routes check these keys (never role
 * names), so an administrator can build any role from this list.
 */
const PERMISSION_GROUPS = [
    { group: 'Students', items: [
        { key: 'students.view', label: 'View student records' },
        { key: 'students.edit', label: 'Add and edit students, upload documents' },
    ] },
    { group: 'Parents', items: [
        { key: 'parents.manage', label: 'View and manage parents, send portal invites' },
    ] },
    { group: 'Applications', items: [
        { key: 'applications.view', label: 'View applications from the website' },
        { key: 'applications.manage', label: 'Change application status and enrol' },
    ] },
    { group: 'Fees', items: [
        { key: 'fees.view', label: 'View invoices, arrears, receipts and statements' },
        { key: 'fees.invoice', label: 'Create invoices' },
        { key: 'fees.payment', label: 'Record payments' },
        { key: 'fees.void', label: 'Void payments and cancel invoices' },
        { key: 'fees.structures', label: 'Manage fee structures and generate term invoices' },
    ] },
    { group: 'Classroom', items: [
        { key: 'attendance.record', label: 'Record attendance' },
        { key: 'progress.write', label: 'Write progress reports' },
        { key: 'progress.release', label: 'Release progress reports to parents' },
    ] },
    { group: 'Reports', items: [
        { key: 'reports.view', label: 'Run reports and fee statements' },
    ] },
    { group: 'Administration', items: [
        { key: 'academic.manage', label: 'Academic setup: years, terms and classes' },
        { key: 'users.manage', label: 'Manage staff users' },
        { key: 'roles.manage', label: 'Manage roles and privileges' },
        { key: 'audit.view', label: 'View the audit trail' },
    ] },
];

const ALL_PERMISSIONS = PERMISSION_GROUPS.flatMap((g) => g.items.map((i) => i.key));

module.exports = { PERMISSION_GROUPS, ALL_PERMISSIONS };
