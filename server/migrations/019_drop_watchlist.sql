-- The Watchlist and friends' recommendations were removed from the app in
-- v2.10 (Now Playing took the Watchlist's place); their tables were kept
-- until now.
DROP TABLE IF EXISTS recommendations;
DROP TABLE IF EXISTS watchlist;
