"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { api } from "@/lib/api";

const NAV = [
  { href: "/", label: "Dashboard" },
  { href: "/upload", label: "Upload" },
  { href: "/documents", label: "Documents" },
  { href: "/validation", label: "Validation errors" },
  { href: "/compare", label: "Comparison" },
  { href: "/search", label: "Search" },
  { href: "/jobs", label: "Processing jobs" },
  { href: "/settings", label: "Settings" },
];

export function Shell({ user, children }: { user: { display_name: string; email: string; role: string }; children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const active = (href: string) => (href === "/" ? pathname === "/" : pathname.startsWith(href));
  async function logout() {
    await api("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }
  return (
    <div className="flex min-h-screen">
      <aside className="hidden w-60 shrink-0 flex-col border-r border-slate-200 bg-white md:flex">
        <div className="border-b border-slate-100 px-5 py-4">
          <p className="text-lg font-semibold text-brand-700">DocuMind AI</p>
          <p className="text-xs text-slate-500">Document intelligence</p>
        </div>
        <nav className="flex-1 space-y-0.5 p-3">
          {NAV.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className={`block rounded-md px-3 py-2 text-sm ${active(n.href) ? "bg-brand-50 font-medium text-brand-700" : "text-slate-600 hover:bg-slate-50"}`}
            >
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="border-t border-slate-100 p-4 text-sm">
          <p className="font-medium">{user.display_name}</p>
          <p className="truncate text-xs text-slate-500">{user.email} · {user.role}</p>
          <button onClick={logout} className="mt-2 text-xs text-brand-600 hover:underline">Sign out</button>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-3 overflow-x-auto border-b border-slate-200 bg-white px-4 py-2 md:hidden">
          <span className="font-semibold text-brand-700">DocuMind</span>
          {NAV.map((n) => (
            <Link key={n.href} href={n.href} className={`whitespace-nowrap text-sm ${active(n.href) ? "font-medium text-brand-700" : "text-slate-600"}`}>{n.label}</Link>
          ))}
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 p-4 md:p-8">{children}</main>
      </div>
    </div>
  );
}
