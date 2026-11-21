# November 21 public source snapshot

This branch updates the October 7 public source snapshot (commit `1d96a326`).
It includes selected application source, tests, and documentation. It is not a
backup of a running installation or a deployment. Local credentials, private
conversations, memory databases, runtime ledgers, and private commit history
are not part of this update. Integrations can require local configuration.

For the web-fetch implementation, see [VerifiedPageFetch.js](../server/research/VerifiedPageFetch.js),
its [regression tests](../tests/verified-page-fetch.test.mjs), and the
[acceptance report](verified-page-fetch-acceptance.md). The report describes
the service run; publication did not start or restart that service.

In the publication checkout, 100 focused tests passed across 12 files covering
page fetching, research evidence, chat, and memory. The frontend build passed,
with asset and bundle-size warnings. These checks are not a full-system test.
