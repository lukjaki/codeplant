/** The first-run window: offers to write an example config. The main page does the work. */
import { emit, listen } from "@tauri-apps/api/event";

interface Result {
  written: boolean;
  doctor: string;
  error?: string;
}

const button = document.getElementById("accept");
const output = document.getElementById("output");

void listen<Result>("firstrun-result", ({ payload }) => {
  if (!output) return;
  if (payload.error) output.textContent = `Could not write the config: ${payload.error}`;
  else if (!payload.written) output.textContent = "~/.codeplant/config.yml exists already. The app did not change it.";
  else output.textContent = `Wrote ~/.codeplant/config.yml and opened it in your editor.\n\ncodeplant doctor --offline:\n${payload.doctor}`;
});

button?.addEventListener("click", () => {
  if (button instanceof HTMLButtonElement) button.disabled = true;
  void emit("firstrun-accept");
});
