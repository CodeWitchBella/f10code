-- Pre-rebase fork data for migration-paths.mjs. Inserts into tables missing at seed time are
-- skipped. Every f10_ table needs a row, plus the upstream rows it references.
INSERT INTO auth_sessions (
  session_id, subject, scopes, method, client_device_type, issued_at, expires_at,
  proof_key_thumbprint
) VALUES (
  'session-rtc', 'one-time-token', '["orchestration:read"]', 'dpop-access-token', 'desktop',
  '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 'jwk-thumbprint'
);

INSERT INTO auth_pairing_links (
  id, credential, method, scopes, subject, created_at, expires_at
) VALUES (
  'link-rtc', 'ABCDEFGHJKLM', 'one-time-token', '["orchestration:read"]', 'one-time-token',
  '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'
);

INSERT INTO f10_rtc_devices (
  session_id, signing_public_key, kem_public_key, mailbox_id, created_at
) VALUES (
  'session-rtc', 'signing-key', 'kem-key', 'mailbox-device', '2026-12-01T00:00:00.000Z'
);

INSERT INTO f10_rtc_pairing_mailboxes (pairing_link_id, mailbox_id)
VALUES ('link-rtc', 'mailbox-pairing');

INSERT INTO f10_vm_access_settings (id, settings_json) VALUES (1, '{}');

INSERT INTO f10_vm_task_raises (root_vm_id, raise_json) VALUES ('vm-root', '{}');
