/**
 * Terminates a Modal sandbox by name, with any exit snapshot, for when a
 * cancelled modal.e2e.test.ts job leaves one billing. Already gone is fine,
 * not knowing is an error.
 * node --import tsx scripts/delete-modal-sandbox.ts bento-e2e-123-1
 */
import { ModalClient, NotFoundError } from "modal";

const name = process.argv[2];
const tokenId = process.env.MODAL_TOKEN_ID;
const tokenSecret = process.env.MODAL_TOKEN_SECRET || process.env.MODAL_SECRET_TOKEN;
const environment = process.env.MODAL_ENVIRONMENT;

if (!name) {
  console.error("usage: delete-modal-sandbox.ts <sandbox name>");
  process.exit(2);
}
if (!tokenId || !tokenSecret) {
  console.error("MODAL_TOKEN_ID and MODAL_TOKEN_SECRET are not set");
  process.exit(2);
}

const client = new ModalClient({
  tokenId,
  tokenSecret,
  ...(environment ? { environment } : {}),
});

try {
  const sandbox = await client.sandboxes.fromName("bento-sandboxes", name, environment ? { environment } : undefined);
  console.log(`${name} outlived its test, terminating it`);
  await sandbox.terminate();
  try {
    const image = await sandbox.experimentalGetExitSnapshot();
    if (image.imageId) await client.images.delete(image.imageId);
  } catch {
    // No exit snapshot was kept. The machine is already stopped.
  }
  console.log(`${name} is terminated`);
} catch (err) {
  if (err instanceof NotFoundError || (err instanceof Error && err.name.includes("NotFound"))) {
    console.log(`${name} is already gone`);
    process.exit(0);
  }
  console.error(`::error::could not confirm whether ${name} still exists`);
  process.exit(1);
}
