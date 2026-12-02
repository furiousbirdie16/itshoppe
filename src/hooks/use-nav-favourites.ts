import { useCallback, useEffect, useState } from "react";

/**
 * The menu tabs a person has starred, by URL. Kept in this browser only: a
 * convenience, so each device has its own list.
 */
const KEY = "nav-favourites";
const EVENT = "nav-favourites-change";

const read = (): string[] => {
  try {
    const raw = localStorage.getItem(KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((u) => typeof u === "string") : [];
  } catch {
    return [];
  }
};

export function useNavFavourites() {
  const [favourites, setFavourites] = useState<string[]>(read);

  useEffect(() => {
    const sync = () => setFavourites(read());
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const toggle = useCallback((url: string) => {
    const now = read();
    const next = now.includes(url) ? now.filter((u) => u !== url) : [...now, url];
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* private window: stays for this visit only */
    }
    setFavourites(next);
    window.dispatchEvent(new Event(EVENT));
  }, []);

  return { favourites, isFavourite: (url: string) => favourites.includes(url), toggle };
}
