# Native context window

This helper selects recent conversation context under a configurable budget, estimates tokens with a conservative character heuristic by default, and keeps assistant tool-call envelopes grouped with matching tool results. Provider adapters should replace the heuristic with tokenizer-specific estimates. The helper is a selection primitive; compaction/summarization and application-specific system instructions remain separate.
