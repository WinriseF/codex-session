# Synthetic cases

`basic-rollout.jsonl` is the synthetic session from the MIT rollout regression suite listed in vendor/README.md. It exercises mixed messages, patch evidence, command output and token counters.

Each row in `reader.json` lists the physical line, start byte, exclusive end byte, offset after the terminator and record type (null for an invalid line). Sequence is the one-based position in the list. A03 decodes to a session ID containing Chinese characters, a wave, a double quote, a backslash and an x. A04 must never commit the broken sample.

`usage.jsonl` is A06. Compare the effective step with the same stream in reverse mirror order. For A07 add a second legacy step with cumulative 300, a matching r2 and its duplicate. For A08 generate three legacy steps with cumulative values 100, 180, 40 and increments 100, 80, 40. For A09 set a parent ID and emit one increment of 120 with cumulative 500. The assertions in `usage.json` refer to totals after reconciliation. These inputs are invented and contain no user logs.
