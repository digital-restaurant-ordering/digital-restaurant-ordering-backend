-- Phase 1 branch setup fields. Apply after migrations 001-003.
BEGIN;

ALTER TABLE branches
    ADD COLUMN aba_qr_image_url text,
    ADD COLUMN aba_account_name varchar(150);

ALTER TABLE branches
    ADD CONSTRAINT ck_branches_aba_qr_image_url_length
        CHECK (aba_qr_image_url IS NULL OR length(aba_qr_image_url) <= 2048);

COMMIT;
