import type { Metadata } from "next";
import type { ReactNode } from "react";
import { APP_NAME } from "@stalcraft/shared";
import "./globals.css";

export const metadata: Metadata = {
  title: APP_NAME,
  description: "Companion for 100% completion of STALCRAFT: X",
};

export default function RootLayout({ children }: { readonly children: ReactNode }) {
  return (
    <html lang="ru">
      <body>{children}</body>
    </html>
  );
}
