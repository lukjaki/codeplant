import { SqliteStore } from "../src/store/sqlite.js";
import { storeConformance } from "./store-conformance.js";

storeConformance("sqlite", async () => new SqliteStore(":memory:"));
