# Bitget ticker recovery after restart

The first scheduled Bitget ticker run on an isolated copy of the owner’s database now binds 3,023 of the 3,088 stock markets in the replay and saves the checkpoint. The same run at `7b4fad3` rejected with `TypeError: Provided value cannot be bound to SQLite parameter 1.`

## Cause

The 3.7 GiB read-only SQLite backup contained 3,115 unresolved Bitget R-prefixed markets, a 322,159-byte directory setting from 04:25:22 UTC, and a checkpoint with zero tickers and bindings. I replayed Bitget’s public symbols and ticker responses captured at 04:43:22 UTC against separate working copies of that backup. The responses each contained 3,654 rows, including 3,088 tokenized-stock USDT pairs in the symbols catalog. The public coin directory contained 5,676 rows. [Symbols endpoint](https://api.bitget.com/api/v2/spot/public/symbols) · [Ticker endpoint](https://api.bitget.com/api/v2/spot/market/tickers) · [Coin directory](https://api.bitget.com/api/v2/spot/public/coins)

The saved directory lists Polygon and Solana deployments for `GMT`. The Solana asset was registered with a maximum pool depth of 4,291.14, and the Polygon asset was absent from the registry. The selector ranked one candidate and looked up the depth of its missing runner-up. Instrumentation showed the second lookup received `undefined`. SQLite rejected it in `MarketBook.poolDepth`, through `chooseContract` and `VenueContracts.sync`, before pair changes and the checkpoint transaction. The 0.1.40 in-memory depth map returned `undefined` for that lookup and the selector used zero. Commit `bf5c39c`, shipped in 0.1.41, moved the lookup to indexed SQLite queries. [Contract selector](packages/engine/src/sources/venue-contracts/evidence.js#L7) · [Pool-depth lookup](packages/engine/src/aggregate/book.js#L598) · [Ticker contract sync](packages/engine/src/sources/cex.js#L207)

## Fix and measurements

- `7e0732e` handles ambiguous labels by selecting a sole eligible, positive-depth deployment directly and comparing depths when two or more candidates qualify. The directory, verification, tie and price checks still apply.
- `04a57b2` tracks the highest receipt sequence per market so a pair rebind can reset its evidence without rescanning sealed segments for every market when the latest-pair cache is capped. The market changes and checkpoint still commit together.
- `ffcb289` puts the latest ticker job failure in `cex:bitget.lastError` on `/api/v1/sources`, including a scheduler deadline. A successful job clears the job error. The daemon logs each distinct failure message once per process.

| Replay | Code | Job wall time | Longest event-loop gap | Contract apply | Outcome |
| --- | --- | ---: | ---: | ---: | --- |
| Owner database backup | `7b4fad3` | 1.31 s | 46 ms | Did not reach apply | SQLite rejection, 0 checkpoint tickers |
| Owner database backup | Fix | 1.69–1.75 s | 195–237 ms | 119–144 ms | 3,023 stocks bound, 3,654 checkpoint tickers |
| Captured feed with capped receipt cache | `7b4fad3` | 9.90 s | 8.60 s | 8.55 s | 3,029 stocks bound |
| Captured feed with capped receipt cache | Fix | 1.41 s | 118 ms | 71 ms | 3,029 stocks bound |

Timings cover the first scheduled ticker run after startup, replaying the captured HTTP bodies in process. They include the 1.25 s source-write batching delay. I flushed startup writes before timing and measured the longest gap with a `setImmediate` heartbeat. The capped-cache fixture seeded 100 sealed receipt segments for the stock markets and set the latest-pair cache limit to 1,000 to force the same eviction path. The fixture used the public directory and preverified Arbitrum assets. The owner backup preserved the actual saved directory and verified assets. The job still uses the 180 s deadline.

## Verification and limits

The first-run regression fails with the same SQLite error on `7b4fad3` and passes with the fix. The store regression covers resets across eviction, late receipts, rollback and restart. The API test covers a failure after successful HTTP, a deadline, deduplication and recovery. `npm test` on Node v22.23.1 completed with 1,124 passing, zero failures and one intentional NFT skip. The archived compatibility tests passed. [Restart regression](packages/engine/test/venue-contracts.test.js#L229) · [Receipt reset regression](packages/store/test/evidence.test.js#L159) · [API and logging regression](packages/api/test/e2e.test.js#L20)

The SQLite backup excluded external sealed receipt files and the replay used an offline transport. The fixed job wrote the checkpoint and produced 3,024 local stock receipt heads. The 3,023 bound stocks were unconfirmed in the offline book until it had a fresh verified USDT/USD market. After the timed job, I replayed a fixture Kraken USDT/USD tick at 0.99885. With that tick, all 3,023 bound stocks became live, including rGABC at 47.665122 USD. The owner node’s exact market-list count after recovery and its production timings remain unverified. I deleted the temporary database copies and response captures.
