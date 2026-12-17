-- Moving a card to another machine. moving_since locks the card while it is
-- exported (lapsing after ten minutes); moved_to names where it went and
-- makes this row a pointer; handoff_id is the move this card last took part
-- in, which makes a repeated import a no-op. features is a tenant table
-- already, so its policy and trigger cover the new columns.
ALTER TABLE features ADD COLUMN moving_since timestamptz;
ALTER TABLE features ADD COLUMN moved_to text;
ALTER TABLE features ADD COLUMN moved_at timestamptz;
ALTER TABLE features ADD COLUMN handoff_id uuid;
