// Copies ../blueprint/plutus.json into public/plutus.json so the app can
// fetch it at runtime. If no blueprint exists yet (on-chain not built), a
// null placeholder is written and the app degrades gracefully instead of
// crashing — see AGENTS.md Golden rule 2.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const blueprintPath = resolve(here, "..", "..", "blueprint", "plutus.json");
const outPath = resolve(here, "..", "public", "plutus.json");

mkdirSync(dirname(outPath), { recursive: true });

if (existsSync(blueprintPath)) {
  const blueprint = JSON.parse(readFileSync(blueprintPath, "utf-8"));
  writeFileSync(outPath, JSON.stringify(blueprint));
  console.log(
    `Copied blueprint (${blueprint.validators?.length ?? 0} validators) to public/plutus.json.`,
  );
} else {
  writeFileSync(outPath, JSON.stringify({ validators: [] }));
  console.log("No blueprint found; wrote an empty placeholder to public/plutus.json.");
}
