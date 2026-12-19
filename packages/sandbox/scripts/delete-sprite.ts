/**
 * Deletes a sprite by name and confirms it. The workflow runs this after
 * sprite.e2e.test.ts whatever happened, since a cancelled job leaves its
 * machine. Already gone is fine. Not being able to tell is an error.
 * node --import tsx scripts/delete-sprite.ts bento-e2e-123-1
 */
import { SpritesClient } from "@fly/sprites";
import { SPRITES_2_API_VERSION, spriteExistsWithRetry } from "../src/sprite.js";

const name = process.argv[2];
const token = process.env.SPRITES_TOKEN;

if (!name) {
  console.error("usage: delete-sprite.ts <sprite name>");
  process.exit(2);
}
if (!token) {
  console.error("SPRITES_TOKEN is not set");
  process.exit(2);
}

const client = new SpritesClient(token, { apiVersion: SPRITES_2_API_VERSION, timeout: 60_000 });

const lookup = (spriteName: string) =>
  spriteExistsWithRetry(client, spriteName, (err) => {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`lookup of ${spriteName} failed (${detail}). Retrying.`);
  });

try {
  if (!(await lookup(name))) {
    console.log(`${name} is already gone`);
    process.exit(0);
  }

  console.log(`${name} outlived its test, deleting it`);
  await client.deleteSprite(name);

  // Confirmed, not assumed: an unnoticed leak keeps billing.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (!(await lookup(name))) {
      console.log(`${name} is deleted`);
      process.exit(0);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  console.error(`::error::${name} is still there a minute after being deleted, and is still being billed`);
  process.exit(1);
} catch (err) {
  // An annotation, so it shows on the job and not only in the log.
  console.error(`::error::could not confirm whether ${name} still exists: ${String(err)}`);
  process.exit(1);
}
