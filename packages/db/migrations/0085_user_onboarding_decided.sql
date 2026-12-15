-- When this person last turned the onboarding walkthrough on or off. Null
-- means nobody chose, so an account found already set up can turn it off.
ALTER TABLE "identity"."user" ADD COLUMN "onboarding_decided_at" timestamptz;
