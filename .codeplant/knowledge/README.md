# codeplant repo knowledge

Read these before planning or changing code here:

- `conventions.md` in this folder: numbered rules (CONV-n) that reviewers cite.
- `/GLOSSARY.md`: the domain vocabulary. Use these terms and no synonyms (for example "change request", never "PR", in code and docs).
- `/docs/design.md` and `/docs/adr/`: why the system is shaped the way it is. ADR-0009 (deterministic Verify) and ADR-0014 (untrusted input) are the ones most often relevant.
- `/docs/artifact-contract.md`: the contract between codeplant and agents. Changing a schema in `src/contract/` means updating this document too.
