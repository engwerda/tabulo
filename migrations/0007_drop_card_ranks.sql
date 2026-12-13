-- migrations/0007_drop_card_ranks.sql
--
-- Drops card_ranks, the card order of a board column, which the plan's rank replaced: a board
-- orders its cards by their plans. No Worker since that change reads or writes it, and the
-- migration runs before the Worker deploys.
DROP TABLE IF EXISTS card_ranks;
