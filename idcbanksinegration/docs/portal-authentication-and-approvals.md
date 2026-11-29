# Portal authentication and approvals

## Email OTP

Set `SMTP_ENCRYPTION_KEY` to 32 random bytes encoded as hex. Keep this deployment
secret stable and use the same value across portal instances. The administrator
enters the SMTP host, port, TLS mode, credentials and sender under **Email
Settings**. The SMTP password is encrypted before storage.

With `DB_SYNC=false`, apply `sql/add_email_otp.sql` before deploying. In **User
Management**, add an email address to each active account. Send a test email from
**Email Settings** and confirm delivery to the administrator's inbox. Select
**Enable email OTP** when ready. Existing password-only sessions must sign in
again. Codes expire after five minutes, with five attempts per code and a
one-minute interval between requests.

## Payment approvals

Set **Bank dispatch schedule** on each approval workflow. Select the bank's
working weekdays and choose to send on the approval day if open or always wait
for the next working day. Days are in Lusaka time. The default is Monday to
Friday and same-day dispatch when open. New instructions use the schedule saved
with their workflow version. Apply `sql/add_payment_dispatch_schedule.sql` before
deploying with `DB_SYNC=false`.

With `DB_SYNC=false`, apply `sql/add_payment_approvals.sql` before deploying.
Before operators submit new payments, an administrator must save a workflow
under **Approval Workflows**. A default workflow covers every bank without
a more specific workflow. Source account rules take precedence over bank rules.

Each stage identifies its eligible users and required approval count. Assign stages to active Payment Approvers or Administrators.
Use a separate Payment Operator account to submit payments. Assigned users decide from **Payment Approvals**. Approvers can return a payment with a correction note or
reject it with a reason. Operators can review both outcomes in **Returned /
rejected**, correct beneficiary and routing fields, and resubmit the same Sage
payment. Each resubmission starts a fresh approval at stage one. The previous
decision and its note remain in **History**. Rejected instructions
remain in approval history. New workflow versions apply to future submissions.
Instructions already queued before deployment continue through their current
dispatch path.


### Approval notifications

Set the public portal base URL with `PAYMENT_PORTAL_URL` for links in approval
emails. Configure and test SMTP under **Email Settings** and add an email
address to each assigned user's account. A stage with multiple eligible
approvers emails them individually. An ordered workflow emails each stage as
it opens. Notification delivery runs in the portal and retries SMTP failures.
Apply `sql/add_approval_notifications.sql` before deployment with `DB_SYNC=false`.
