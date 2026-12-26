/**
 * PLACEHOLDER — this file currently verifies nothing, and that is deliberate.
 *
 * WHAT IT USED TO VERIFY. Against the real Device program on an authorised Ubuntu host, end to end
 * through the product's own SSH transport, three things:
 *   1. install → start → HTTPS proof → start replayed → stop, with the real subcommands and a real TLS
 *      identity on Ubuntu naming the same instance the product was told;
 *   2. a wrong token digest refused by the real subcommand with exit 62, and mapped by the product to
 *      its own conflict;
 *   3. the executor forwarding nothing the product did not produce for the artifact and root under test
 *      — a byte-for-byte allowlist of the three request texts.
 *
 * WHY NONE OF IT CAN BE RUN AS IT STANDS. Every one of the three had the Device program's management
 * subcommands as its object — `install-manual`, `manual-start`, `manual-stop`. Those were removed from
 * the Device program by the project's ruling: the Device speaks only the device protocol, and
 * installing, starting, stopping, upgrading and uninstalling are the product's to do, over SSH, with
 * shell. The `kind: "run"` proof the first case read was issued by those subcommands and is gone with
 * them (contract §3: the product now confirms a start itself, over HTTPS). The third case matched the
 * exact bytes of the request text the product composed for them, and that composer is gone too.
 *
 * So this is not a matter of adjusting assertions: the thing under test no longer exists. The cases
 * were removed rather than rewritten into an "equivalent" flow, because an equivalent flow could not
 * be run here and now — the remote scripts it would exercise are still being written, and running them
 * needs the authorised host — and a suite that compiles but has never been executed would claim more
 * than it proves.
 *
 * WHAT REPLACES IT, AND WHEN. The same journey, with the remote scripts in place of the subcommands,
 * on a real Linux host: install → start → the product's own HTTPS confirmation → stop → upgrade →
 * uninstall (contract §6). That is to be written once the scripts are complete and the host is at
 * hand, by whoever runs that end-to-end pass. `test-utils/rust-manual-ubuntu-executor.ts` is kept for
 * it: it now only carries a script's text to the host and brings back what the host said.
 *
 * HOW THIS FILE IS KEPT OUT OF THE WAY. It is excluded by `vitest.config.mts` unless both
 * `AW_RUST_MANUAL_UBUNTU_HOST` and `AW_RUST_MANUAL_UBUNTU_DEVICE` are set, exactly as before. It
 * collects no test. Unselected, nothing in it runs. Selected, vitest fails it for collecting nothing —
 * on purpose: selecting it says "run the end-to-end pass", and there is none here to run yet. It can
 * therefore neither pass and be counted, nor skip and be mistaken for coverage.
 */
console.info("Not yet rewritten: Rust manual-management transport ↔ Ubuntu scripts integration — the remote scripts are not complete; see the note at the top of this file");
