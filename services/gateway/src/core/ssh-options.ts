// core/ssh-options.ts — connect options for the ssh, scp and rsync commands the gateway still runs.
//
// macOS ssh can fail outright on a host name whose first address does not
// answer (`ssh mini.local` resolving a link-local IPv6 address first:
// "connect to host mini.local port 22: Undefined error: 0") instead of trying
// the next one. With a ConnectTimeout it moves on to the IPv4 address (ledger
// F56). BatchMode makes a missing key fail at once instead of waiting on a
// prompt nobody sees.
//
// Shell-string forms, for a command run through bash. Every word is a fixed
// literal with no shell metacharacter or quote, so the string is already
// quoted, and single quotes make the rsync remote shell one word.

/** For a non-interactive ssh or scp. */
export const SSH_CONNECT_SHELL_OPTIONS = '-o ConnectTimeout=10 -o BatchMode=yes';

/** For an interactive ssh: bounded connect, prompts still allowed. */
export const SSH_INTERACTIVE_CONNECT_SHELL_OPTIONS = '-o ConnectTimeout=10';

/** rsync's remote shell carrying the same options, as one shell word: `-e 'ssh …'`. */
export const RSYNC_SSH_SHELL_OPTION = `-e 'ssh ${SSH_CONNECT_SHELL_OPTIONS}'`;
