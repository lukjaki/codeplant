import { afterEach } from "vitest";
import { resetFlags } from "../src/flags.js";

// Every test starts with all of codeplant's feature flags off, whatever an earlier test turned on.
afterEach(() => resetFlags());
