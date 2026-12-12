// a live feed of the account's newest revision; returns a function that stops it.
export type RevisionFeed = (receive: (revision: number | null) => void) => () => void;

export function observeRevisions(feed: RevisionFeed, current: () => boolean, changed: () => void) {
  let previous: number | null | undefined;
  let closed = false;
  const stop = feed(revision => {
    if (closed || !current()) return;
    // the first snapshot closes the gap between fetching and subscribing.
    if (revision !== previous) { previous = revision; changed(); }
  });
  return () => { closed = true; stop(); };
}
