import { SidebarProvider } from "@/components/ui/sidebar";
import { useSidebar } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/AppSidebar";
import { Sun, Moon, Menu, Eye, EyeOff, PlusCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useState, useEffect } from "react";
import { BranchSwitcher } from "@/components/BranchSwitcher";
import { usePrivacy } from "@/contexts/PrivacyContext";
import { NavSearch } from "@/components/NavSearch";
import { QuickAddDialog } from "@/components/QuickAdd";
import { useAuth } from "@/contexts/AuthContext";
import { useLocation, useNavigate } from "react-router-dom";

const THEME_KEY = "itshoppe.theme";

function HeaderBar() {
  // Remembered on this device; index.html applies it before the first paint.
  const [darkMode, setDarkMode] = useState(() => document.documentElement.classList.contains("dark"));
  const { toggleSidebar } = useSidebar();
  const { hidden, toggle: togglePrivacy } = usePrivacy();
  const { role } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [quickAddOpen, setQuickAddOpen] = useState(false);

  // The home-screen shortcut opens it with ?quick-add on the address.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (role !== "admin" || !params.has("quick-add")) return;
    setQuickAddOpen(true);
    params.delete("quick-add");
    const rest = params.toString();
    navigate({ pathname: location.pathname, search: rest ? `?${rest}` : "" }, { replace: true });
  }, [location.search, location.pathname, role, navigate]);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", darkMode);
    try { localStorage.setItem(THEME_KEY, darkMode ? "dark" : "light"); } catch { /* private mode: this visit only */ }
  }, [darkMode]);

  return (
    // Must fit a 360px phone: wider, and the whole page opens zoomed in.
    <header className="h-14 flex items-center justify-between gap-1 border-b-2 border-b-primary px-2 sm:px-4 md:px-6 bg-card sticky top-0 z-10">
      <div className="flex shrink-0 items-center gap-1 sm:gap-2">
        <Button variant="ghost" size="icon" onClick={toggleSidebar} className="h-8 w-8 rounded-lg">
          <Menu className="h-5 w-5" />
        </Button>
        <NavSearch />
      </div>
      <div className="flex min-w-0 items-center gap-0.5 sm:gap-2">
        {role === "admin" && (
          <>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setQuickAddOpen(true)}
              className="h-8 w-8 rounded-lg shrink-0"
              title="Quick Add: record a bank or cash entry"
              aria-label="Quick Add"
            >
              <PlusCircle className="h-[18px] w-[18px]" />
            </Button>
            <QuickAddDialog open={quickAddOpen} onOpenChange={setQuickAddOpen} />
          </>
        )}
        <BranchSwitcher />
        {/* Next to the branch switcher, where the eye is already looking. */}
        <Button
          variant="ghost"
          size="icon"
          onClick={togglePrivacy}
          className="h-8 w-8 rounded-lg"
          title={hidden ? "Show amounts" : "Hide amounts"}
          aria-label={hidden ? "Show amounts" : "Hide amounts"}
          aria-pressed={hidden}
        >
          {hidden ? <EyeOff className="h-4 w-4 text-amber-500" /> : <Eye className="h-4 w-4" />}
        </Button>
        <Button variant="ghost" size="icon" onClick={() => setDarkMode(!darkMode)} className="h-8 w-8 rounded-lg">
          {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </Button>
      </div>
    </header>
  );
}

export function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <SidebarProvider>
      <div className="min-h-screen flex w-full overflow-x-clip bg-background">
        <AppSidebar />
        <div className="flex-1 flex flex-col min-w-0">
          <HeaderBar />
          <main className="flex-1 p-3 sm:p-4 md:p-8 overflow-auto">
            <div className="max-w-6xl mx-auto animate-fade-in">
              {children}
            </div>
          </main>
        </div>
      </div>
    </SidebarProvider>
  );
}
