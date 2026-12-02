import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Search, Star } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { useAuth } from "@/contexts/AuthContext";
import { useNavFavourites } from "@/hooks/use-nav-favourites";
import { visibleNav, type NavItem } from "@/components/AppSidebar";

/**
 * Jump to any tab by typing its name: Ctrl+K (⌘K on a Mac), or the search
 * button in the top bar, which is how it opens on a phone.
 */
export function NavSearch() {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const { role } = useAuth();
  const { favourites } = useNavFavourites();
  const { topLevel, groups } = useMemo(() => visibleNav(role === "admin"), [role]);

  const favouriteItems = useMemo(() => {
    const all = [...topLevel, ...groups.flatMap((g) => g.items)];
    return favourites.map((u) => all.find((i) => i.url === u)).filter((i): i is NavItem => !!i);
  }, [favourites, topLevel, groups]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const go = (url: string) => {
    setOpen(false);
    navigate(url);
  };

  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

  const item = (i: NavItem, group: string, keyPrefix = "") =>
    i.url && !i.soon ? (
      <CommandItem key={keyPrefix + i.url} value={`${keyPrefix}${i.title} ${group}`} onSelect={() => go(i.url!)}>
        <i.icon className="mr-2 h-4 w-4 text-muted-foreground" />
        <span>{i.title}</span>
        {group && <span className="ml-auto text-xs text-muted-foreground">{group}</span>}
      </CommandItem>
    ) : null;

  return (
    <>
      <Button
        variant="ghost"
        onClick={() => setOpen(true)}
        className="h-8 rounded-lg px-2 text-muted-foreground sm:w-48 sm:justify-start sm:border sm:bg-background sm:px-3"
        aria-label="Search tabs"
        title={`Search tabs (${isMac ? "⌘" : "Ctrl+"}K)`}
      >
        <Search className="h-4 w-4 sm:mr-2" />
        <span className="hidden sm:inline text-sm font-normal">Go to…</span>
        <kbd className="ml-auto hidden sm:inline rounded border bg-muted px-1.5 text-[10px] font-medium">{isMac ? "⌘K" : "Ctrl K"}</kbd>
      </Button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandInput placeholder="Type a tab name, e.g. bank" />
        <CommandList>
          <CommandEmpty>No tab by that name.</CommandEmpty>
          {favouriteItems.length > 0 && (
            <CommandGroup heading={<span className="inline-flex items-center gap-1"><Star className="h-3 w-3 fill-amber-400 text-amber-500" /> Favourites</span>}>
              {favouriteItems.map((i) => item(i, "", "★ "))}
            </CommandGroup>
          )}
          {topLevel.length > 0 && <CommandGroup>{topLevel.map((i) => item(i, ""))}</CommandGroup>}
          {groups.map((g) => (
            <CommandGroup key={g.label} heading={g.label}>
              {g.items.map((i) => item(i, g.label))}
            </CommandGroup>
          ))}
        </CommandList>
      </CommandDialog>
    </>
  );
}
