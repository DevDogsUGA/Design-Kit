"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { ReactNode } from "react";

export function NavLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const tab = useSearchParams().get("tab") ?? "none";
  const router = useRouter();

  return (
    <nav className="flex gap-4 p-4">
      <Link
        href={href}
        prefetch={false}
        aria-current={pathname === href ? "page" : undefined}
      >
        {children}
      </Link>
      <span>{`Path ${pathname}, tab ${tab}`}</span>
      <button type="button" onClick={() => router.refresh()}>
        Refresh
      </button>
    </nav>
  );
}
