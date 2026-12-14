/**
 * GitHub's OAuth round trip drops `?waitlist=swarms`, so the intent is kept
 * in storage until a signed in board takes it.
 */
export const WAITLIST_PARAM = "waitlist";
export const WAITLIST_VALUE = "swarms";
const KEY = "bento.swarmWaitlistPending";

interface IntentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function storage(): IntentStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function captureWaitlistIntent(
  location: { search: string; pathname: string; hash: string },
  store: IntentStorage | null = storage(),
  replace: (url: string) => void = (url) => window.history.replaceState(null, "", url),
): void {
  const params = new URLSearchParams(location.search);
  if (params.get(WAITLIST_PARAM) !== WAITLIST_VALUE) return;
  try {
    store?.setItem(KEY, "1");
  } catch {
  }
  params.delete(WAITLIST_PARAM);
  const search = params.toString();
  replace(`${location.pathname}${search ? `?${search}` : ""}${location.hash}`);
}

export function hasWaitlistIntent(store: IntentStorage | null = storage()): boolean {
  try {
    return store?.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * The intent also rides in the address, for a verification link opened in
 * another browser.
 */
export function signInCallbackURL(store: IntentStorage | null = storage()): string {
  return hasWaitlistIntent(store) ? `/?${WAITLIST_PARAM}=${WAITLIST_VALUE}` : "/";
}

export function takeWaitlistIntent(store: IntentStorage | null = storage()): boolean {
  try {
    if (store?.getItem(KEY) !== "1") return false;
    store.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}
