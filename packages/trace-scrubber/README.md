# @farmslot/trace-scrubber

The one text scrubber Farmslot applies to text that leaves this host: run trace exports
(ADR-039 Amendment 10) and evidence review bundles (ADR-082), in the CLI and in the gateway.

## Source layout

- `src/scrub.ts` owns `TraceScrubber`: fixed, linear patterns for named tokens, private keys,
  DSNs, emails, secret-named variables, home paths, and this host's exact secret values, users
  and machine names.
- `src/evidence-scrubber.ts` owns the evidence gate's redact-vs-refuse split. Credentials
  (`secret-value`, `token`, `private-key`, `dsn`, `secret-variable`) and a client profile's
  gateway address refuse the bundle, judged on the raw text as well as the scrubbed one; emails,
  usernames, home paths and machines are replaced in place. The bundle builder refuses absolute
  local paths before this gate runs.
- `src/host-inputs.ts` (`@farmslot/trace-scrubber/host`) reads what this host must keep out: the
  provider environment, node and automation tokens, the LiteLLM key, client gateway profiles
  (parsed by `@farmslot/credential-store`), evidence sink secrets, pool machine names and SSH
  users.
- `src/store-files.ts` holds the fail-closed store reads those inputs and trace export share.

## Maintenance rules

- The root export stays free of file system reads so any consumer can scrub given inputs.
- A store file that exists but cannot be read throws: the scrubber never runs without its inputs.
- Bump `SCRUBBER_VERSION` in `src/evidence-scrubber.ts` when a rule changes what a bundle may hold.
- Errors name files, never their contents.

## Local quality

Run `yarn quality` in this directory before changing the package.
